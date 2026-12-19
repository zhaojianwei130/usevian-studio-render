import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("源码不得通过命令解释器启动外部程序", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const hits: string[] = [];
  for (const file of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const source = await readFile(path, "utf8");
    if (/\b(?:exec|execSync)\s*\(|\bshell\s*:\s*true\b/.test(source)) hits.push(path);
  }
  expect(hits).toEqual([]);
});
