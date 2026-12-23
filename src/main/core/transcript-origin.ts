/**
 * claude 在 /clear、compact 出来的新 transcript 开头写着它从哪个 session 接着来（derived-from）。SessionStart hook 没到时
 * 靠它补上接替链（BTL-313）。放在 core 下：hook 处理是同步的。
 */
import { closeSync, openSync, readSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** derived-from 在开头几行。 */
const HEAD_BYTES = 64 * 1024;
const CHAINED = new Set(["clear", "compact"]);

/** 开头这段文字里 derived-from 写的来源（只认 /clear、compact）。 */
export function derivedFromText(text: string): string[] {
  for (const line of text.split("\n")) {
    if (!line.includes('"derived-from"')) continue;
    try {
      const o = JSON.parse(line) as { type?: unknown; sessions?: { id?: unknown; via?: unknown }[] };
      if (o.type !== "derived-from" || !Array.isArray(o.sessions)) continue;
      return o.sessions.flatMap((s) => (typeof s.id === "string" && typeof s.via === "string" && CHAINED.has(s.via) ? [s.id] : []));
    } catch {
      continue;
    }
  }
  return [];
}

export function derivedFrom(path: string): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    return derivedFromText(buf.toString("utf8", 0, readSync(fd, buf, 0, HEAD_BYTES, 0)));
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** 和 oldTranscript 同一个目录里、since 以后写过、写着从 oldId 接来的那个 session id；没有为 null。 */
export async function findCleared(oldTranscript: string, oldId: string, since: number): Promise<string | null> {
  const dir = dirname(oldTranscript);
  try {
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".jsonl") || name === basename(oldTranscript)) continue;
      const file = join(dir, name);
      if ((await stat(file)).mtimeMs < since) continue;
      const handle = await open(file, "r");
      try {
        const buf = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
        if (derivedFromText(buf.toString("utf8", 0, bytesRead)).includes(oldId)) return name.slice(0, -".jsonl".length);
      } finally {
        await handle.close();
      }
    }
  } catch {
    return null;
  }
  return null;
}
