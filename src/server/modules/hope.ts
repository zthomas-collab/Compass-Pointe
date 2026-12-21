import { z } from "zod";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError } from "../errors";
import { parseOrThrow } from "./identity";
import { writeAudit } from "./shared";
import { hopeSystemPrompt } from "./hope-prompt";

/**
 * HOPE: each organization's AI operations assistant, on Amazon Ergo through Amazon Bedrock's OpenAI-compatible
 * Chat Completions endpoint. Active members of an organization chat with it; it reads that organization's records
 * through the read-only tools below (no personal details of volunteers or givers) and can save the organization's
 * Operating Guidelines Profile once an admin or editor confirms it.
 *
 * Configuration (server only): AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key), HOPE_REGION (default us-east-1),
 * HOPE_MODEL (default global.amazon.ergo-1.0), HOPE_BASE_URL (optional override of the endpoint).
 */

const HISTORY_SENT = 30; // most recent messages sent to the model with each question
const HISTORY_SHOWN = 100;
const MAX_TOOL_ROUNDS = 6;
const MESSAGE_MAX = 4000;

type Access = { orgName: string; canSaveProfile: boolean };

const uuid = z.string().uuid();
const notFound = () => new AppError("NOT_FOUND", "Organization not found.");

/** Active members of the organization only. Admins and editors may also save its profile. */
export async function assertHopeAccess(tx: Tx, userId: string, orgId: string): Promise<Access> {
  if (!uuid.safeParse(orgId).success) throw notFound();
  const r = await tx.query<{ display_name: string; role: string }>(
    `SELECT o.display_name, m.role::text AS role FROM organization_memberships m
       JOIN organizations o ON o.id = m.org_id JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
    [orgId, userId],
  );
  if (!r.length) throw notFound();
  return { orgName: r[0].display_name, canSaveProfile: r[0].role === "ORG_ADMIN" || r[0].role === "EDITOR" };
}

export type HopeMessage = { role: "user" | "assistant"; content: string; createdAt: string };

export async function getHopeThread(driver: Driver, userId: string, orgId: string): Promise<{ orgName: string; messages: HopeMessage[] }> {
  return runIn(driver, { kind: "system" }, async (tx) => {
    const access = await assertHopeAccess(tx, userId, orgId);
    const rows = await readThread(tx, userId, orgId, HISTORY_SHOWN);
    return { orgName: access.orgName, messages: rows.map((m) => ({ role: m.role, content: m.content, createdAt: m.created_at.toISOString() })) };
  });
}

async function readThread(tx: Tx, userId: string, orgId: string, limit: number) {
  const rows = await tx.query<{ role: "user" | "assistant"; content: string; created_at: Date }>(
    `SELECT role, content, created_at FROM hope_messages WHERE org_id = $1 AND user_id = $2
      ORDER BY created_at DESC, id DESC LIMIT $3`,
    [orgId, userId, limit],
  );
  return rows.reverse();
}

/** Starts the conversation over. Saved profile stays. */
export async function clearHopeThread(driver: Driver, userId: string, orgId: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    await assertHopeAccess(tx, userId, orgId);
    await tx.query(`DELETE FROM hope_messages WHERE org_id = $1 AND user_id = $2`, [orgId, userId]);
  });
}

// ---------------------------------------------------------------------------
// Tools. Every query is pinned to the caller's organization and selects only non-personal columns.
// ---------------------------------------------------------------------------

type ToolDef = { name: string; description: string; parameters: Record<string, unknown> };
const noArgs = { type: "object", properties: {}, additionalProperties: false };

const READ_TOOLS: ToolDef[] = [
  { name: "get_org_overview", description: "The organization's type, verification status, service types, counties served, and active disasters (events) in those counties.", parameters: noArgs },
  { name: "list_sites_and_inventory", description: "Staging sites (name, city, county, hours, visibility, last confirmed) with each site's resources and stock: availability, quantity, unit, last confirmed.", parameters: noArgs },
  { name: "list_projects_and_volunteers", description: "Volunteer projects with their needs or shifts (urgency, times, slots needed) and how many volunteers are confirmed or pending for each. No volunteer names or contacts.", parameters: noArgs },
  { name: "list_offers_and_trades", description: "In-kind offers givers sent to the organization (type, description, status; no giver contact details) and the organization's Trading Post listings.", parameters: noArgs },
];
const SAVE_TOOL: ToolDef = {
  name: "save_operating_profile",
  description: "Save the Operating Guidelines Profile. Call only after the user explicitly confirmed the exact summary you showed.",
  parameters: { type: "object", properties: { profile: { type: "string", description: "The confirmed profile, as shown to the user." } }, required: ["profile"], additionalProperties: false },
};

async function runTool(tx: Tx, orgId: string, userId: string, access: Access, name: string, rawArgs: string): Promise<unknown> {
  switch (name) {
    case "get_org_overview": {
      const [org] = await tx.query(
        `SELECT o.display_name AS name, o.org_type::text AS type, o.status::text AS status,
                coalesce((SELECT array_agg(service_type ORDER BY service_type) FROM organization_service_types WHERE org_id = o.id), '{}') AS service_types,
                coalesce((SELECT array_agg(c.name || ', ' || c.state ORDER BY c.name) FROM organization_counties oc JOIN counties c ON c.id = oc.county_id
                           WHERE oc.org_id = o.id), '{}') AS counties_served
           FROM organizations o WHERE o.id = $1`, [orgId]);
      const events = await tx.query(
        `SELECT DISTINCT e.name, e.hazard_type::text AS hazard, e.starts_on, e.summary FROM events e
           JOIN event_counties ec ON ec.event_id = e.id JOIN organization_counties oc ON oc.county_id = ec.county_id
          WHERE oc.org_id = $1 AND e.status = 'ACTIVE' ORDER BY e.starts_on DESC LIMIT 20`, [orgId]);
      return { ...org, active_events: events };
    }
    case "list_sites_and_inventory":
      return tx.query(
        `SELECT s.name, s.city, s.county, s.state, s.hours_text AS hours, s.visibility::text AS visibility, s.last_confirmed_at,
                coalesce(json_agg(json_build_object('name', r.name, 'category', r.category_code, 'visibility', r.visibility::text,
                  'availability', a.availability_status::text, 'quantity', a.reported_quantity, 'unit', a.quantity_unit,
                  'last_confirmed_at', a.last_confirmed_at) ORDER BY r.name) FILTER (WHERE r.id IS NOT NULL), '[]') AS resources
           FROM staging_sites s
           LEFT JOIN resources r ON r.site_id = s.id AND r.archived_at IS NULL AND r.status = 'ACTIVE'
           LEFT JOIN resource_availability a ON a.resource_id = r.id
          WHERE s.org_id = $1 AND s.archived_at IS NULL AND s.status = 'ACTIVE'
          GROUP BY s.id ORDER BY s.name LIMIT 100`, [orgId]);
    case "list_projects_and_volunteers":
      return tx.query(
        `SELECT p.title, p.status::text AS status, p.zip, left(p.description, 500) AS description,
                coalesce(json_agg(json_build_object('need', n.title, 'type', n.need_type::text, 'urgency', n.urgency::text,
                  'starts_at', n.starts_at, 'ends_at', n.ends_at, 'slots_needed', n.slots_needed,
                  'confirmed', (SELECT count(*) FROM volunteer_commitments v WHERE v.need_id = n.id AND v.status IN ('CONFIRMED','ATTENDED')),
                  'pending', (SELECT count(*) FROM volunteer_commitments v WHERE v.need_id = n.id AND v.status = 'PENDING_EMAIL'))
                  ORDER BY n.starts_at NULLS LAST) FILTER (WHERE n.id IS NOT NULL), '[]') AS needs
           FROM projects p LEFT JOIN project_needs n ON n.project_id = p.id
          WHERE p.org_id = $1 GROUP BY p.id ORDER BY p.created_at DESC LIMIT 50`, [orgId]);
    case "list_offers_and_trades": {
      const offers = await tx.query(
        `SELECT contribution_type::text AS type, left(description, 500) AS description, status::text AS status, created_at
           FROM contribution_offers WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50`, [orgId]);
      const listings = await tx.query(
        `SELECT title, category::text AS category, quantity, quantity_unit AS unit, exchange_type::text AS exchange_type,
                looking_for, status, updated_at
           FROM trade_listings WHERE org_id = $1 ORDER BY updated_at DESC LIMIT 50`, [orgId]);
      return { offers, trading_post_listings: listings };
    }
    case "save_operating_profile": {
      if (!access.canSaveProfile) return { error: "Only organization admins and editors can save the profile." };
      const args = z.object({ profile: z.string().trim().min(1).max(8000) }).safeParse(safeJson(rawArgs));
      if (!args.success) return { error: "The profile must be 1 to 8000 characters." };
      await tx.query(
        `INSERT INTO hope_profiles (org_id, profile, confirmed_by) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET profile = EXCLUDED.profile, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now()`,
        [orgId, args.data.profile, userId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "HOPE_PROFILE_SAVED", subjectType: "organization", subjectId: orgId });
      return { saved: true };
    }
    default:
      return { error: `Unknown tool ${name}.` };
  }
}

function safeJson(s: string): unknown {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Model client: Bedrock's OpenAI-compatible Chat Completions.
// ---------------------------------------------------------------------------

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function hopeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AWS_BEARER_TOKEN_BEDROCK);
}

async function complete(messages: ChatMessage[], tools: ToolDef[], fetcher: Fetcher): Promise<{ content: string | null; tool_calls?: ToolCall[] }> {
  const key = process.env.AWS_BEARER_TOKEN_BEDROCK;
  if (!key) throw new AppError("CONFLICT", "HOPE isn't set up yet: the server needs a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK).");
  const base = process.env.HOPE_BASE_URL ?? `https://bedrock-runtime.${process.env.HOPE_REGION ?? "us-east-1"}.amazonaws.com/openai/v1`;
  const res = await fetcher(`${base.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: process.env.HOPE_MODEL ?? "global.amazon.ergo-1.0",
      messages,
      tools: tools.map((t) => ({ type: "function", function: t })),
      max_tokens: 4000,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    // Never echo the provider's body to users: it can include request details.
    console.error(JSON.stringify({ level: "error", action: "hope", status: res.status }));
    throw new AppError(res.status === 429 ? "RATE_LIMITED" : "CONFLICT", "HOPE couldn't answer just now. Please try again in a moment.");
  }
  const json = (await res.json()) as { choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[] };
  const msg = json.choices?.[0]?.message;
  if (!msg) throw new AppError("CONFLICT", "HOPE couldn't answer just now. Please try again in a moment.");
  return { content: msg.content ?? null, tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined };
}

/** One question to HOPE: stores it, runs the model with read tools, stores and returns the answer. */
export async function askHope(
  driver: Driver, userId: string, orgId: string, raw: unknown, fetcher: Fetcher = fetch,
): Promise<{ reply: HopeMessage }> {
  const { message } = parseOrThrow(z.object({ message: z.string().trim().min(1, "Type a message").max(MESSAGE_MAX) }), raw);
  const ctx = await runIn(driver, { kind: "system" }, async (tx) => {
    const access = await assertHopeAccess(tx, userId, orgId);
    const profile = await tx.query<{ profile: string }>(`SELECT profile FROM hope_profiles WHERE org_id = $1`, [orgId]);
    const history = await readThread(tx, userId, orgId, HISTORY_SENT);
    await tx.query(`INSERT INTO hope_messages (org_id, user_id, role, content) VALUES ($1, $2, 'user', $3)`, [orgId, userId, message]);
    return { access, profile: profile[0]?.profile ?? null, history };
  });

  const messages: ChatMessage[] = [
    { role: "system", content: hopeSystemPrompt({ orgName: ctx.access.orgName, today: new Date().toDateString(), profile: ctx.profile, canSaveProfile: ctx.access.canSaveProfile }) },
    ...ctx.history.map((m) => ({ role: m.role, content: m.content }) as ChatMessage),
    { role: "user", content: message },
  ];
  const tools = ctx.access.canSaveProfile ? [...READ_TOOLS, SAVE_TOOL] : READ_TOOLS;

  let answer: string | null = null;
  for (let round = 0; round <= MAX_TOOL_ROUNDS && answer === null; round++) {
    const out = await complete(messages, round === MAX_TOOL_ROUNDS ? [] : tools, fetcher);
    if (!out.tool_calls) {
      answer = out.content?.trim() || "Sorry, I don't have an answer for that. Could you rephrase?";
      break;
    }
    messages.push({ role: "assistant", content: out.content, tool_calls: out.tool_calls });
    for (const call of out.tool_calls) {
      // Re-checks membership for every tool call, in case it was removed mid-conversation.
      const result = await runIn(driver, { kind: "system" }, async (tx) => {
        const access = await assertHopeAccess(tx, userId, orgId);
        return runTool(tx, orgId, userId, access, call.function.name, call.function.arguments);
      });
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result).slice(0, 60_000) });
    }
  }
  const content = (answer ?? "Sorry, that took too many steps. Please ask a narrower question.").slice(0, 20000);
  const row = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ created_at: Date }>(
      `INSERT INTO hope_messages (org_id, user_id, role, content) VALUES ($1, $2, 'assistant', $3) RETURNING created_at`,
      [orgId, userId, content]));
  return { reply: { role: "assistant", content, createdAt: row[0].created_at.toISOString() } };
}
