// 核心进程的数据密钥（BTL-310）：safeStorage 只在主进程里有，所以主进程用它加密保管一把 32 字节的随机密钥，
// 启动核心进程时经 port 交过去（不走命令行和环境变量）。核心进程用它同步加解密 webhook 地址、手机配对。
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { SecretBox } from "../notify/secret-box";

export const DATA_KEY_FILE = "core-secret.key";

export interface DataKeyDeps {
  box: SecretBox;
  file: string;
  read?: (file: string) => Promise<Buffer> | Buffer;
  write?: (file: string, data: Uint8Array) => Promise<void> | void;
  rename?: (from: string, to: string) => Promise<void> | void;
  now?: () => number;
  log?: (m: string, e?: unknown) => void;
}

/**
 * 读出数据密钥（base64）；没有就新建一把存起来。系统加密存储不能用时返回 null（核心进程那边就当作不能加密）。
 * 存着的解不开（换了钥匙串、换了机器、钥匙串一时打不开）：旧文件改名留着（以后钥匙串好了还能手动换回来，不覆盖），
 * 换一把新的，之前用旧密钥加密的值读不出来，界面按「需要重新填写」显示。挪不开旧文件或存不下新密钥时返回 null：
 * 存不下的密钥下次启动（包括核心进程重启）就没了，用它加密的东西都会读不出来，不如当作不能加密。
 * 主进程每次运行只调一次（index.ts 在第一次起核心之前读好、缓存结果），核心进程每次重启拿到的是同一把。
 * 文件读写都是异步的：主进程的线程不做同步 fs（BTL-309 的 shipherd/main-thread）。
 */
export async function loadDataKey(d: DataKeyDeps): Promise<string | null> {
  if (!d.box.available()) return null;
  const read = d.read ?? ((f: string) => readFile(f));
  const write = d.write ?? ((f: string, data: Uint8Array) => writeFile(f, data, { mode: 0o600 }));
  let stored: Buffer | null;
  try {
    stored = await read(d.file);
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
  if (stored) {
    const aside = `${d.file}.unreadable-${(d.now ?? Date.now)()}`;
    try {
      await (d.rename ?? rename)(d.file, aside);
      d.log?.(`data key: kept the unreadable key as ${aside}`);
    } catch (e) {
      d.log?.("data key: could not move the unreadable key aside; secrets cannot be saved this run", e);
      return null;
    }
  }
  const key = randomBytes(32).toString("base64");
  try {
    await write(d.file, d.box.encrypt(key));
  } catch (e) {
    d.log?.("data key: saving the key failed; secrets cannot be saved this run", e);
    return null;
  }
  return key;
}
