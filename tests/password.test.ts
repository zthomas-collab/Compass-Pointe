import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "@/server/password";

describe("password hashing", () => {
  it("verifies the right password only, and salts every hash", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("correct horse battery");
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
    expect(await verifyPassword("", a)).toBe(false);
  });

  it("never matches a missing or malformed hash", async () => {
    for (const bad of [null, undefined, "", "plain", "scrypt$1$2$3", "bcrypt$a$b$c$d$e", "scrypt$99999999$8$1$AAAA$AAAA", "scrypt$16384$8$1$AAAA$AAAA"]) {
      expect(await verifyPassword("anything", bad as string | null | undefined), String(bad)).toBe(false);
    }
  });
});
