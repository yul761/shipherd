// 核心进程的数据密钥（BTL-310）：safeStorage 只在主进程里有，所以主进程用它加密保管一把 32 字节的随机密钥，
// 启动核心进程时经 port 交过去（不走命令行和环境变量）。核心进程用它同步加解密 webhook 地址、手机配对。
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { SecretBox } from "../notify/secret-box";

export const DATA_KEY_FILE = "core-secret.key";

export interface DataKeyDeps {
  box: SecretBox;
  file: string;
  read?: (file: string) => Buffer;
  write?: (file: string, data: Uint8Array) => void;
  log?: (m: string, e?: unknown) => void;
}

/**
 * 读出数据密钥（base64）；没有就新建一把存起来。系统加密存储不能用时返回 null（核心进程那边就当作不能加密）。
 * 存着的解不开（换了钥匙串、换了机器）：换一把新的，之前用旧密钥加密的值读不出来，界面按「需要重新填写」显示。
 */
export function loadDataKey(d: DataKeyDeps): string | null {
  if (!d.box.available()) return null;
  const read = d.read ?? ((f: string) => readFileSync(f));
  const write = d.write ?? ((f: string, data: Uint8Array) => writeFileSync(f, data, { mode: 0o600 }));
  let stored: Buffer | null;
  try {
    stored = read(d.file);
  } catch {
    stored = null;
  }
  if (stored) {
    try {
      const key = d.box.decrypt(new Uint8Array(stored));
      if (Buffer.from(key, "base64").length === 32) return key;
      d.log?.("data key: the stored key has the wrong length; making a new one");
    } catch (e) {
      d.log?.("data key: the stored key could not be decrypted; making a new one", e);
    }
  }
  const key = randomBytes(32).toString("base64");
  try {
    write(d.file, d.box.encrypt(key));
  } catch (e) {
    d.log?.("data key: saving the key failed; secrets saved now will not survive a restart", e);
  }
  return key;
}
