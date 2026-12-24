// 截图证据的副本：session 给的是 worktree 里的路径，worktree 会删、文件会被覆盖，交上来时复制一份到数据目录。
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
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
  async save(path: string): Promise<string | null> {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > IMAGE_MAX_BYTES) return null;
      const bytes = await readFile(path);
      const type = TYPES.find((t) => t.magic(bytes));
      if (!type) return null;
      const name = `${createHash("sha256").update(bytes).digest("hex")}.${type.ext}`;
      await mkdir(this.dir, { recursive: true });
      await writeFile(join(this.dir, name), bytes);
      return name;
    } catch {
      return null;
    }
  }

  /** 界面显示用的 data URL；只认自己存的文件名。 */
  async dataUrl(name: string): Promise<string | null> {
    const m = /^[0-9a-f]{64}\.(\w+)$/.exec(name);
    const type = m && TYPES.find((t) => t.ext === m[1]);
    if (!type) return null;
    try {
      return `data:${type.mime};base64,${(await readFile(join(this.dir, name))).toString("base64")}`;
    } catch {
      return null;
    }
  }
}
