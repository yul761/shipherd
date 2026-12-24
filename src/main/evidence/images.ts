// 截图证据的副本：session 给的是 worktree 里的路径，worktree 会删、文件会被覆盖，交上来时复制一份到数据目录。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const TYPES: { ext: string; mime: string; magic: (b: Buffer) => boolean }[] = [
  { ext: "png", mime: "image/png", magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: "jpg", mime: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "gif", mime: "image/gif", magic: (b) => b.toString("latin1", 0, 4) === "GIF8" },
  { ext: "webp", mime: "image/webp", magic: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
];

export class EvidenceImages {
  constructor(private readonly dir: string) {}

  /** 读得到、是图片、不超过上限才存，返回存下的文件名；否则 null。 */
  save(path: string): string | null {
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > IMAGE_MAX_BYTES) return null;
      const bytes = readFileSync(path);
      const type = TYPES.find((t) => t.magic(bytes));
      if (!type) return null;
      const name = `${createHash("sha256").update(bytes).digest("hex")}.${type.ext}`;
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, name), bytes);
      return name;
    } catch {
      return null;
    }
  }

  /** 界面显示用的 data URL；只认自己存的文件名。 */
  dataUrl(name: string): string | null {
    const m = /^[0-9a-f]{64}\.(\w+)$/.exec(name);
    const type = m && TYPES.find((t) => t.ext === m[1]);
    if (!type) return null;
    try {
      return `data:${type.mime};base64,${readFileSync(join(this.dir, name)).toString("base64")}`;
    } catch {
      return null;
    }
  }
}
