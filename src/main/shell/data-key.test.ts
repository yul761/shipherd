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
    rename: (a: string, b: string) => {
      const v = files.get(a);
      if (!v) throw new Error("ENOENT");
      files.set(b, v);
      files.delete(a);
    },
    now: () => 7,
  };
}

describe("loadDataKey", () => {
  it("makes a 32-byte key once, stores it encrypted, and returns the same key next time", async () => {
    const s = store();
    const box = fakeSecretBox();
    const k1 = await loadDataKey({ box, file: "/k", ...s });
    expect(Buffer.from(k1!, "base64")).toHaveLength(32);
    expect(s.files.get("/k")!.toString("utf8")).not.toContain(k1!);
    expect(await loadDataKey({ box, file: "/k", ...s })).toBe(k1);
  });

  it("returns null when the system encryption is not available", async () => {
    const box = { ...fakeSecretBox(), available: () => false };
    expect(await loadDataKey({ box, file: "/k", ...store() })).toBeNull();
  });

  it("keeps an undecryptable key aside (never overwrites it) and makes a new one", async () => {
    const s = store();
    s.files.set("/k", Buffer.from("garbage"));
    const box = { ...fakeSecretBox(), decrypt: () => { throw new Error("bad"); } };
    const k = await loadDataKey({ box, file: "/k", ...s });
    expect(Buffer.from(k!, "base64")).toHaveLength(32);
    expect(s.files.get("/k.unreadable-7")!.toString()).toBe("garbage");
    expect(s.files.get("/k")!.toString()).not.toBe("garbage");
  });

  it("returns null instead of an unsaved key, and leaves the old file alone when it cannot be moved aside", async () => {
    const failWrite = { ...store(), write: () => { throw new Error("EACCES"); } };
    expect(await loadDataKey({ box: fakeSecretBox(), file: "/k", ...failWrite })).toBeNull();
    const s = store();
    s.files.set("/k", Buffer.from("garbage"));
    const box = { ...fakeSecretBox(), decrypt: () => { throw new Error("bad"); } };
    expect(await loadDataKey({ box, file: "/k", ...s, rename: () => { throw new Error("EBUSY"); } })).toBeNull();
    expect(s.files.get("/k")!.toString()).toBe("garbage");
  });
});
