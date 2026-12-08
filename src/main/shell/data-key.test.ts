import { describe, expect, it } from "vitest";
import { fakeSecretBox } from "../testing/fake-secret-box";
import { loadDataKey } from "./data-key";

function store() {
  const files = new Map<string, Buffer>();
  return {
    files,
    read: (f: string) => {
      const b = files.get(f);
      if (!b) throw new Error("ENOENT");
      return b;
    },
    write: (f: string, d: Uint8Array) => void files.set(f, Buffer.from(d)),
  };
}

describe("loadDataKey", () => {
  it("makes a 32-byte key once, stores it encrypted, and returns the same key next time", () => {
    const s = store();
    const box = fakeSecretBox();
    const k1 = loadDataKey({ box, file: "/k", ...s });
    expect(Buffer.from(k1!, "base64")).toHaveLength(32);
    expect(s.files.get("/k")!.toString("utf8")).not.toContain(k1!);
    expect(loadDataKey({ box, file: "/k", ...s })).toBe(k1);
  });

  it("returns null when the system encryption is not available", () => {
    const box = { ...fakeSecretBox(), available: () => false };
    expect(loadDataKey({ box, file: "/k", ...store() })).toBeNull();
  });

  it("makes a new key when the stored one cannot be decrypted", () => {
    const s = store();
    s.files.set("/k", Buffer.from("garbage"));
    const box = { ...fakeSecretBox(), decrypt: () => { throw new Error("bad"); } };
    const k = loadDataKey({ box, file: "/k", ...s });
    expect(Buffer.from(k!, "base64")).toHaveLength(32);
  });
});
