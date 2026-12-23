import { afterAll, beforeAll, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { confirmEmail, registerPublicAccount, resolveSession, sendEmailConfirmation } from "@/server/modules/identity";
import { freshDb } from "./helpers/db";

/** Public accounts prove their email address with a link (tokens in auth_tokens, migration 0001). */

let db: Driver;
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const sys = <T>(sql: string, params: unknown[] = []) => runIn(db, { kind: "system" }, (tx) => tx.query<T>(sql, params));
const signUp = (email: string) => registerPublicAccount(db, {
  displayName: "[TEST] Resident", email, acceptTerms: "on", password: "resident password 1", passwordConfirm: "resident password 1",
});
const tokens = async (email: string) => (await sys<{ body_text: string }>(
  `SELECT body_text FROM notification_jobs WHERE recipient_email = $1 AND kind = 'EMAIL_CONFIRM' ORDER BY created_at, id`, [email]))
  .map((m) => /\/auth\/confirm\?token=([\w-]+)/.exec(m.body_text)![1]);
const verified = async (sessionToken: string) => (await resolveSession(db, sessionToken))!.emailVerified;

beforeAll(async () => { db = await freshDb(); });
afterAll(async () => db?.close());

it("sign-up sends one link; it confirms the account once, and only a hash of it is stored", async () => {
  const { sessionToken, userId } = await signUp("v-one@example.test");
  const [token, ...more] = await tokens("v-one@example.test");
  expect(more).toHaveLength(0);
  expect(await verified(sessionToken)).toBe(false);
  expect(await sys(`SELECT 1 FROM auth_tokens WHERE token_hash = $1`, [token])).toHaveLength(0);
  expect(await code(confirmEmail(db, userId, "wrong"))).toBe("VALIDATION");
  await confirmEmail(db, userId, token);
  expect(await verified(sessionToken)).toBe(true);
  expect(await code(confirmEmail(db, userId, token))).toBe("OK"); // pressing twice is not an error
  expect(await code(sendEmailConfirmation(db, userId))).toBe("CONFLICT");
  expect(await sys(`SELECT 1 FROM audit_logs WHERE action = 'EMAIL_CONFIRMED' AND subject_id = $1`, [userId])).toHaveLength(1);
});

it("a link works only for the account it was made for, and only the newest one, for 3 days", async () => {
  const a = await signUp("v-a@example.test");
  const b = await signUp("v-b@example.test");
  const [first] = await tokens("v-a@example.test");
  expect(await code(confirmEmail(db, b.userId, first))).toBe("VALIDATION");
  await sendEmailConfirmation(db, a.userId);
  expect(await code(confirmEmail(db, a.userId, first))).toBe("VALIDATION");
  const second = (await tokens("v-a@example.test")).find((t) => t !== first)!;
  await sys(`UPDATE auth_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [a.userId]);
  expect(await code(confirmEmail(db, a.userId, second))).toBe("VALIDATION");
  expect([await verified(a.sessionToken), await verified(b.sessionToken)]).toEqual([false, false]);
});
