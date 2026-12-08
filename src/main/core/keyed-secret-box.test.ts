import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KeyedSecretBox, isKeyedCipher } from "./keyed-secret-box";

const key = randomBytes(32).toString("base64");

describe("KeyedSecretBox", () => {
  it("round-trips with the data key and marks its own ciphertexts", () => {
    const box = new KeyedSecretBox(key);
    const c = box.encrypt("https://hooks.example/abc");
    expect(isKeyedCipher(c)).toBe(true);
    expect(Buffer.from(c).toString("utf8")).not.toContain("hooks.example");
    expect(box.decrypt(c)).toBe("https://hooks.example/abc");
  });

  it("is unavailable without a key, like safeStorage on a machine without a keychain", () => {
    const box = new KeyedSecretBox(null);
    expect(box.available()).toBe(false);
    expect(() => box.encrypt("x")).toThrow();
  });

  it("decrypts an older safeStorage ciphertext from the warmed cache, and throws when it was not warmed", async () => {
    const box = new KeyedSecretBox(key);
    const legacy = new Uint8Array([1, 2, 3, 4, 5]);
    expect(() => box.decrypt(legacy)).toThrow();
    await box.warm([legacy], async (b64) => b64.map(() => "old-plain"));
    expect(box.decrypt(legacy)).toBe("old-plain");
  });

  it("rejects a ciphertext that was tampered with", () => {
    const box = new KeyedSecretBox(key);
    const c = box.encrypt("secret");
    c[c.length - 1] ^= 1;
    expect(() => box.decrypt(c)).toThrow();
  });

  it("only sends legacy ciphertexts to be warmed", async () => {
    const box = new KeyedSecretBox(key);
    const own = box.encrypt("mine");
    const seen: string[][] = [];
    await box.warm([own, new Uint8Array([9, 9])], async (b64) => (seen.push(b64), b64.map(() => null)));
    expect(seen).toEqual([[Buffer.from([9, 9]).toString("base64")]]);
  });
});
