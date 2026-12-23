import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { AppError, httpStatus } from "./errors";
import type { SessionUser } from "./modules/identity";
import { rateLimit } from "./rate-limit";
import { getCurrentUser } from "./session";

/**
 * JSON route handlers for signed-in features driven from the browser (messaging).
 *
 *  - Signed out, or a second factor still owed: 401.
 *  - Writes (anything but GET/HEAD) must come from this site: the Origin header's host must match the request's host.
 *    The session cookie is SameSite=Lax as well; this is the second lock.
 *  - Per-user rate limit (in-memory, per instance: see rate-limit.ts).
 *  - AppError -> its HTTP status and a safe message; anything else -> 500 without details.
 *  - Never cached.
 */
export async function apiHandler(
  req: NextRequest,
  opts: { rate: [name: string, limit: number, windowMs: number] },
  fn: (user: SessionUser) => Promise<unknown>,
): Promise<NextResponse> {
  const headers = { "Cache-Control": "no-store" };
  try {
    const user = await getCurrentUser();
    if (!user) throw new AppError("UNAUTHENTICATED", "Sign in to continue.");
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) {
      throw new AppError("FORBIDDEN", "Cross-site requests are not allowed.");
    }
    const [name, limit, windowMs] = opts.rate;
    const rl = rateLimit(`${name}:${user.id}`, limit, windowMs);
    if (!rl.ok) {
      return NextResponse.json({ error: { code: "RATE_LIMITED", message: "Too many requests. Try again shortly." } },
        { status: 429, headers: { ...headers, "Retry-After": String(rl.retryAfterSec) } });
    }
    const result = await fn(user);
    return NextResponse.json(result ?? { ok: true }, { headers });
  } catch (err) {
    if (err instanceof AppError) {
      return NextResponse.json({ error: { code: err.code, message: err.message, fieldErrors: err.fieldErrors } },
        { status: httpStatus(err), headers });
    }
    console.error("api error", { path: req.nextUrl.pathname, name: (err as Error)?.name });
    return NextResponse.json({ error: { code: "INTERNAL", message: "Something went wrong." } }, { status: 500, headers });
  }
}

export function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  try {
    return !!host && new URL(origin).host === host;
  } catch {
    return false;
  }
}

const MAX_JSON_BYTES = 32 * 1024;

/** Reads a small JSON body. Anything else is a validation error. */
export async function readJson(req: NextRequest, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    throw new AppError("VALIDATION", "Send JSON.");
  }
  const text = await req.text();
  if (text.length > maxBytes) throw new AppError("VALIDATION", "Request too large.");
  try {
    const v: unknown = text ? JSON.parse(text) : {};
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new AppError("VALIDATION", "Malformed JSON.");
  }
}

/** Query string as a plain object (repeated keys: last wins). */
export function query(req: NextRequest): Record<string, string> {
  return Object.fromEntries(req.nextUrl.searchParams.entries());
}

/** Upload bodies are capped before parsing (a 10 MB file plus multipart overhead). */
export const MAX_UPLOAD_BODY_BYTES = 10 * 1024 * 1024 + 64 * 1024;

/** Reads one uploaded file from a multipart form. Anything else is a validation error. */
export async function readUpload(req: NextRequest, field = "file"): Promise<{ bytes: Buffer; name: string }> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
    throw new AppError("VALIDATION", "Send the file as a form upload.");
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (!declared || declared > MAX_UPLOAD_BODY_BYTES) throw new AppError("VALIDATION", "Files must be 10 MB or smaller.", { [field]: ["Too large"] });
  const form = await req.formData().catch(() => { throw new AppError("VALIDATION", "Malformed upload."); });
  const file = form.get(field);
  if (!(file instanceof File) || file.size === 0) throw new AppError("VALIDATION", "Choose a file to upload.", { [field]: ["Required"] });
  if (file.size > MAX_UPLOAD_BODY_BYTES) throw new AppError("VALIDATION", "Files must be 10 MB or smaller.", { [field]: ["Too large"] });
  return { bytes: Buffer.from(await file.arrayBuffer()), name: file.name };
}
