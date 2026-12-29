// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import { callback } from "../../jobs/callback.ts";
import { parseJob } from "../../jobs/protocol.ts";
import { probeRequest } from "./job-fixtures.ts";

const job = parseJob(probeRequest("https://example.invalid"), false);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("容器六次临时失败后返回耗尽状态", async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
  const pending = callback(job, "done", { kind: "probe" }, Date.now() + 1_500_000);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await pending).toBe("exhausted");
  expect(send).toHaveBeenCalledTimes(6);
});

it("容器遇到明确永久拒绝不再重试", async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 410 }));
  const pending = callback(job, "failed", { code: "timeout" }, Date.now() + 1_500_000);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await pending).toBe("rejected");
  expect(send).toHaveBeenCalledOnce();
});

// 只替换磁盘和媒体 I/O，保留执行计时、上传后的清理及终态判断。
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  mkdir: async () => {},
  realpath: async (path: string) => path,
  rm: async () => { await new Promise(resolve => setTimeout(resolve, 2_000)); },
}));
vi.mock("../../executor/still.ts", () => ({
  renderStill: async () => ({ image: "image.png", width: 128, height: 128 }),
}));
vi.mock("../../jobs/transfer.ts", () => ({
  download: async () => "摘要",
  outputFile: async () => ({ bytes: 123, path: "image.png" }),
  upload: async (_url: string, _file: unknown, _type: string, signal: AbortSignal) => {
    await new Promise(resolve => setTimeout(resolve, 899_999));
    signal.throwIfAborted();
    return { bytes: 123, sha256: "摘要" };
  },
}));

it("临界上传成功后清理跨过执行期限仍报成功", async () => {
  const { runJob } = await import("../../jobs/run.ts");
  vi.useFakeTimers();
  vi.setSystemTime(35_000);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
  const still = parseJob({
    ...probeRequest("https://example.invalid"), kind: "still", still: { format: "png" }, timeout_ms: 900_000,
    manifest_url: "https://example.invalid/manifest", output_urls: { image: "https://example.invalid/image" },
  }, false);
  const result = runJob(still, { workRoot: "/tmp/jobs", maxAssetBytes: 1024 }, new AbortController().signal, 1_500_000);
  await vi.advanceTimersByTimeAsync(902_000);
  expect(await result).toMatchObject({ event: "done", data: { outputs: { image: { bytes: 123 } } } });
});
