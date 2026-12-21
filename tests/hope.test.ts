import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { askHope, clearHopeThread, getHopeThread, type Fetcher } from "@/server/modules/hope";
import { createResource, createSite } from "@/server/modules/sites";
import { freshDb } from "./helpers/db";
import { makeOrg, makeUser, site } from "./helpers/fixtures";

let db: Driver;
let editor: string, viewer: string, outsider: string, org: string;

/** Stand-in for Bedrock: returns the scripted replies in order and records each request body. */
function scripted(...replies: object[]): Fetcher & { bodies: { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] }[] } {
  const bodies: never[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as never);
    const message = replies[bodies.length - 1];
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
  }) as Fetcher & { bodies: never[] };
  f.bodies = bodies;
  return f;
}
const toolCall = (...names: string[]) => ({
  content: null,
  tool_calls: names.map((name, i) => ({ id: `call_${i}`, type: "function", function: { name, arguments: "{}" } })),
});

beforeAll(async () => {
  process.env.AWS_BEARER_TOKEN_BEDROCK = "test-key";
  db = await freshDb();
  editor = await makeUser(db, "hope-editor@example.test");
  viewer = await makeUser(db, "hope-viewer@example.test");
  outsider = await makeUser(db, "hope-outsider@example.test");
  org = await makeOrg(db, { name: "Hope Pantry", members: [{ userId: editor, role: "EDITOR" }, { userId: viewer, role: "VIEWER" }] });
  const s = await createSite(db, editor, org, site({ name: "[TEST] Water point" }));
  await createResource(db, editor, s, { categoryCode: "WATER", name: "Bottled water", visibility: "PUBLIC", availabilityStatus: "LIMITED", reportedQuantity: "40", quantityUnit: "cases" });
  await runIn(db, { kind: "system" }, (tx) => tx.query(
    `INSERT INTO contribution_offers (contributor_name, email, zip, contribution_type, description, consent_contact, consent_share, organization_id, status, is_synthetic)
     VALUES ('[TEST] Private Giver', 'private.giver@example.test', '28801', 'DRINKING_WATER', 'Two pallets of water', true, true, $1, 'MATCHED', true)`, [org]));
}, 60_000);
afterEach(async () => {
  await clearHopeThread(db, editor, org);
  await clearHopeThread(db, viewer, org);
});
afterAll(() => db.close());

describe("HOPE", () => {
  it("answers from the organization's records through every read tool, without personal details", async () => {
    const f = scripted(toolCall("get_org_overview", "list_sites_and_inventory", "list_projects_and_volunteers", "list_offers_and_trades"),
      { content: "You have 40 cases of water at Water point." });
    const { reply } = await askHope(db, editor, org, { message: "How much water do we have?" }, f);
    expect(reply.content).toBe("You have 40 cases of water at Water point.");

    const second = f.bodies[1].messages;
    expect(second[0].role).toBe("system");
    expect(second[0].content).toContain("built exclusively for [TEST] Hope Pantry's disaster relief account");
    const toolText = second.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(toolText).toContain("Bottled water");
    expect(toolText).toContain("Two pallets of water");
    expect(toolText).not.toContain("private.giver@example.test");
    expect(toolText).not.toContain("Private Giver");
    expect(toolText).not.toMatch(/"error"/);

    const thread = await getHopeThread(db, editor, org);
    expect(thread.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("keeps each member's conversation private", async () => {
    await askHope(db, editor, org, { message: "Editor question" }, scripted({ content: "Editor answer" }));
    expect((await getHopeThread(db, viewer, org)).messages).toEqual([]);
  });

  it("lets editors save the confirmed profile and uses it next time; viewers get no save tool", async () => {
    const save = { content: null, tool_calls: [{ id: "s1", type: "function", function: { name: "save_operating_profile", arguments: JSON.stringify({ profile: "We run food and water PODs in Buncombe County." }) } }] };
    await askHope(db, editor, org, { message: "Yes, save it." }, scripted(save, { content: "Saved." }));
    const next = scripted({ content: "Hi again." });
    await askHope(db, viewer, org, { message: "Hello" }, next);
    expect(next.bodies[0].messages[0].content).toContain("We run food and water PODs in Buncombe County.");
    expect(next.bodies[0].tools.map((t) => t.function.name)).not.toContain("save_operating_profile");
  });

  it("refuses people outside the organization", async () => {
    await expect(getHopeThread(db, outsider, org)).rejects.toThrow(/not found/);
    await expect(askHope(db, outsider, org, { message: "hi" }, scripted({ content: "x" }))).rejects.toThrow(/not found/);
  });

  it("says plainly when it is not connected, and hides provider errors", async () => {
    const key = process.env.AWS_BEARER_TOKEN_BEDROCK;
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    await expect(askHope(db, editor, org, { message: "hi" }, scripted())).rejects.toThrow(/isn't set up yet/);
    process.env.AWS_BEARER_TOKEN_BEDROCK = key;
    const failing: Fetcher = async () => new Response("secret upstream detail", { status: 500 });
    await expect(askHope(db, editor, org, { message: "hi" }, failing)).rejects.toThrow(/couldn't answer just now/);
  });
});
