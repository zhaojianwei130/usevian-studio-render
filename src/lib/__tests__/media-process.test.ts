// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { probe } from "../../executor/local.ts";
import { killGraceMs, runMedia } from "../media-process.ts";

let dir: string;
let count = 0;

beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "media-process-")); });
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllEnvs(); });

// 模拟收到 SIGTERM 后还要收尾一段时间才退出的 FFmpeg；ignore 模式完全不理会 SIGTERM。
async function slowExit(mode: "linger" | "ignore") {
  const id = count++;
  const ready = join(dir, `ready-${id}`), marker = join(dir, `exited-${id}`);
  const script = join(dir, `child-${id}.cjs`);
  await writeFile(script, `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      if (${JSON.stringify(mode)} === "ignore") return;
      setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); }, 500);
    });
    fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const bin = join(dir, `bin-${id}`);
  await writeFile(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  await chmod(bin, 0o755);
  const pid = async () => {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
    return Number(await readFile(ready, "utf8"));
  };
  return { bin, marker, pid };
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

it("执行器取消探测后，等子进程真正退出才返回，上层清理目录时进程已不在", async () => {
  const child = await slowExit("linger");
  vi.stubEnv("FFPROBE_PATH", child.bin);
  const controller = new AbortController();
  const pending = probe(join(dir, "missing"), [], controller.signal).catch(error => error);
  const pid = await child.pid();
  controller.abort();
  const error = await pending;
  expect(error).toBeInstanceOf(Error);
  expect(existsSync(child.marker)).toBe(true);
  expect(alive(pid)).toBe(false);
});

it("子进程不理会 SIGTERM 时，超过宽限强制结束后才返回", async () => {
  const child = await slowExit("ignore");
  const controller = new AbortController();
  const pending = runMedia(child.bin, [], { signal: controller.signal }).catch(error => error);
  const pid = await child.pid();
  const start = performance.now();
  controller.abort(new Error("关停"));
  const error = await pending;
  expect(performance.now() - start).toBeGreaterThanOrEqual(killGraceMs - 50);
  expect(error).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
  expect(alive(pid)).toBe(false);
}, 30_000);

it("超时同样等进程退出，并以 ETIMEDOUT 区分", async () => {
  const child = await slowExit("linger");
  const error = await runMedia(child.bin, [], { timeout: 1000 }).catch(e => e);
  expect(error).toMatchObject({ code: "ETIMEDOUT" });
  expect(existsSync(child.marker)).toBe(true);
}, 30_000);

it("正常退出返回输出，非零退出码带上 stderr，已中止的信号不启动进程", async () => {
  expect(await runMedia(process.execPath, ["-e", "process.stdout.write('完成')"])).toEqual({ stdout: "完成", stderr: "" });
  const { stdout } = await runMedia(process.execPath, ["-e", "process.stdout.write('ab')"], { encoding: "buffer" });
  expect(Buffer.isBuffer(stdout) && stdout.toString()).toBe("ab");
  await expect(runMedia(process.execPath, ["-e", "process.stderr.write('坏'); process.exit(3)"]))
    .rejects.toMatchObject({ code: 3, stderr: "坏" });
  const marker = join(dir, "never");
  await expect(runMedia(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`],
    { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(marker)).toBe(false);
});
