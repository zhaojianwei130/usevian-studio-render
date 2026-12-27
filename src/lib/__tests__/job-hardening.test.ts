// SPDX-License-Identifier: AGPL-3.0-only
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { manifestMaxBytes } from "../../executor/local.ts";
import { registerComposeExecutor } from "../../jobs/executor.ts";
import { parseJob } from "../../jobs/protocol.ts";
import { createJobServer } from "../../server/server.ts";
import { makeJobVideo, probeRequest, query } from "./job-fixtures.ts";

const log: string[] = [];
const bodies: Record<string, unknown> = {};
let base: string, endpoint: string, root: string;
let video: Buffer;
let progressDelayMs = 0;
let service: ReturnType<typeof createJobServer> | undefined;
let restore: (() => void) | undefined;

const receiver = createServer(async (req, res) => {
  const path = req.url!.split("?")[0]!;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.method === "GET") {
    if (path === "/source") return res.end(video);
    if (path === "/manifest") return res.end('{"version":1}');
    // 合法 JSON，但体积超过清单限额，执行器不应再整份读入内存。
    if (path === "/huge-manifest") return res.end('{"version":1}' + " ".repeat(manifestMaxBytes));
    return res.writeHead(404).end();
  }
  if (req.method === "PUT") return res.end();
  if (req.method === "POST" && path.startsWith("/cb/")) {
    const event = path.slice(4);
    log.push(event + ":arrive");
    bodies[event] = JSON.parse(Buffer.concat(chunks).toString());
    if (event === "progress") await sleep(progressDelayMs);
    log.push(event + ":end");
    return res.end();
  }
  res.writeHead(404).end();
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地监听失败");
  return "http://127.0.0.1:" + address.port;
}

beforeAll(async () => {
  base = await listen(receiver);
  root = await mkdtemp(join(tmpdir(), "job-hardening-"));
  video = await readFile(await makeJobVideo(root));
});

afterAll(async () => {
  receiver.close();
  receiver.closeAllConnections();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  log.length = 0;
  for (const key of Object.keys(bodies)) delete bodies[key];
  progressDelayMs = 0;
  service = createJobServer("test", {
    RENDER_KEY: "test-key", ALLOW_HTTP: "1", WORK_ROOT: join(root, "jobs"), MAX_ASSET_BYTES: String(64 * 1024 ** 2),
  });
  endpoint = await listen(service.server);
});

afterEach(async () => {
  await service?.stop();
  restore?.();
  restore = undefined;
});

function composeRequest(manifest = "/manifest") {
  return {
    ...probeRequest(base), kind: "compose", manifest_url: base + manifest + "?" + query,
    output_urls: { video: base + "/video?" + query },
  };
}

async function submit(job: object) {
  const res = await fetch(endpoint + "/run", {
    method: "POST", body: JSON.stringify(job), headers: { "X-Render-Key": "test-key" },
  });
  expect(res.status).toBe(202);
  await res.body?.cancel();
}

it("清单不沿用视频素材的下载限额，超过清单上限即报文件过大", async () => {
  const run = vi.fn();
  restore = registerComposeExecutor({ run });
  await submit(composeRequest("/huge-manifest"));
  await vi.waitFor(() => expect(log).toContain("failed:end"), { timeout: 10_000 });
  expect(run).not.toHaveBeenCalled();
  expect(bodies.failed).toMatchObject({ code: "asset_too_large", retryable: false });
});

it("终态通知等在途进度请求结束后才发出", async () => {
  progressDelayMs = 800;
  restore = registerComposeExecutor({
    async run({ assetPaths, outputDir }) {
      const movie = join(outputDir, "video.mp4");
      await copyFile(assetPaths.as_1!, movie);
      return { video: movie, cover: null };
    },
  });
  await submit(composeRequest());
  await vi.waitFor(() => expect(log).toContain("done:end"), { timeout: 10_000 });
  const done = log.indexOf("done:arrive");
  const progress = log.flatMap((entry, i) => entry === "progress:end" ? [i] : []);
  expect(progress.length).toBeGreaterThan(0);
  for (const i of progress) expect(i).toBeLessThan(done);
});

it("视频和封面不能使用同一个上传地址", () => {
  const url = "https://127.0.0.1/out?" + query;
  for (const kind of ["compose", "transcode"] as const) {
    const job = kind === "compose"
      ? { ...probeRequest("https://127.0.0.1"), kind, manifest_url: "https://127.0.0.1/m" }
      : {
        ...probeRequest("https://127.0.0.1"), kind, asset_urls: { source: "https://127.0.0.1/s" },
        transcode: { width: 720, height: 1280, fit: "crop", video_max_kbps: 4000, crf: 23, audio_kbps: 128, cover_at_ms: 0 },
      };
    expect(() => parseJob({ ...job, output_urls: { video: url, cover: url } }, false)).toThrow("output_urls");
    // 空查询分隔符写法不同，实际请求路径相同，同样算重复。
    expect(() => parseJob({ ...job, output_urls: { video: "https://127.0.0.1/out", cover: "https://127.0.0.1/out?" } }, false))
      .toThrow("output_urls");
    expect(parseJob({ ...job, output_urls: { video: url, cover: url + "&cover" } }, false).kind).toBe(kind);
  }
});
