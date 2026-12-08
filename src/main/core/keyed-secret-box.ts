// 核心进程里的加密存储（BTL-310）。Electron 的 safeStorage 只在主进程里有，而且是同步接口用不了跨进程，
// 所以主进程用 safeStorage 保管一把数据密钥（core-secret.key），启动核心进程时交给它；核心用这把密钥
// AES-256-GCM 同步加解密（webhook 地址、手机配对）。旧版本直接用 safeStorage 加密的密文，启动时
// 一次性请主进程解开放进内存（warm），之后照样能读；新写的一律用数据密钥。
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SecretBox } from "../notify/secret-box";

const MAGIC = Buffer.from("SHK1", "ascii");
const IV_LEN = 12;
const TAG_LEN = 16;

export const isKeyedCipher = (data: Uint8Array): boolean => data.length > MAGIC.length + IV_LEN + TAG_LEN && Buffer.from(data.subarray(0, MAGIC.length)).equals(MAGIC);

export class KeyedSecretBox implements SecretBox {
  private readonly key: Buffer | null;
  private readonly legacy = new Map<string, string>();

  constructor(keyB64: string | null) {
    const k = keyB64 ? Buffer.from(keyB64, "base64") : null;
    this.key = k && k.length === 32 ? k : null;
  }

  available(): boolean {
    return this.key !== null;
  }

  encrypt(plain: string): Uint8Array {
    if (!this.key) throw new Error("encryption is not available");
    const iv = randomBytes(IV_LEN);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return new Uint8Array(Buffer.concat([MAGIC, iv, c.getAuthTag(), body]));
  }

  decrypt(data: Uint8Array): string {
    if (isKeyedCipher(data)) {
      if (!this.key) throw new Error("encryption is not available");
      const b = Buffer.from(data);
      const iv = b.subarray(MAGIC.length, MAGIC.length + IV_LEN);
      const tag = b.subarray(MAGIC.length + IV_LEN, MAGIC.length + IV_LEN + TAG_LEN);
      const d = createDecipheriv("aes-256-gcm", this.key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(b.subarray(MAGIC.length + IV_LEN + TAG_LEN)), d.final()]).toString("utf8");
    }
    const plain = this.legacy.get(Buffer.from(data).toString("base64"));
    if (plain === undefined) throw new Error("this secret was written by an older Shipherd and could not be decrypted");
    return plain;
  }

  /** 旧版本 safeStorage 的密文：请主进程解开（decryptLegacy 按顺序返回，解不了是 null），放进内存。 */
  async warm(blobs: Uint8Array[], decryptLegacy: (cipherB64: string[]) => Promise<(string | null)[]>): Promise<void> {
    const todo = blobs.filter((b) => !isKeyedCipher(b)).map((b) => Buffer.from(b).toString("base64"));
    if (todo.length === 0) return;
    const plain = await decryptLegacy(todo);
    todo.forEach((b64, i) => {
      const p = plain[i];
      if (typeof p === "string") this.legacy.set(b64, p);
    });
  }
}
