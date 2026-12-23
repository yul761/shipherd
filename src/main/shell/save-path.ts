import { join } from "node:path";

/**
 * 保存框的默认位置：「文档」文件夹，取不到（Windows 上没有或被重定向时 Electron 会抛错）就用主目录，
 * 都取不到就只给文件名，由系统决定放哪。
 */
export function defaultSavePath(getPath: (name: "documents" | "home") => string, fileName: string): string {
  for (const name of ["documents", "home"] as const) {
    try {
      const dir = getPath(name);
      if (dir) return join(dir, fileName);
    } catch {
      // 换下一个
    }
  }
  return fileName;
}
