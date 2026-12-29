import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { registerComposeExecutor, type ComposeExecutor } from "../../jobs/executor.ts";
import { createJobServer } from "../../server/server.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { expectedVideo, makeJobVideo, probeRequest, query, token } from "./job-fixtures.ts";

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  time: number;
}

const gets: string[] = [];
const puts: Received[] = [];
const events: Received[] = [];
let base: string, endpoint: string, root: string, work: string;
let video: Buffer, cover: Buffer;
let rejectUploads = false, retries = 0, rejectProgress = false;
let retryStatus = 500;
let service: ReturnType<typeof createJobServer> | undefined;
let restoreExecutor: (() => void) | undefined;

const receiver = createServer(async (req, res) => {
  const path = req.url!.split("?")[0]!;
  const received = { path, body: await buffer(req), headers: req.headers, time: Date.now() };
  if (req.method === "GET") {
    gets.push(path);
    if (path === "/source") return res.end(video);
    if (path === "/manifest") return res.end('{"version":1}');
    if (path === "/redirect") return res.writeHead(302, { Location: base + "/source" }).end();
    if (path === "/stall") return;
    if (path === "/truncated") {
      res.writeHead(200, { "Content-Length": video.length, Connection: "close" });
      return res.end(video.subarray(0, -1));
    }
    if (path === "/large") {
      res.write(video);
      return res.end(video);
    }
    return res.writeHead(404).end();
  }
  if (req.method === "PUT") {
    puts.push(received);
    return res.writeHead(rejectUploads ? 500 : 200).end();
  }
  if (req.method === "POST" && path.startsWith("/cb/")) {
    events.push(received);
    const fail = path === "/cb/progress" ? rejectProgress : retries-- > 0;
    return res.writeHead(fail ? retryStatus : 200).end();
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
  root = await mkdtemp(join(tmpdir(), "job-http-"));
  work = join(root, "jobs");
  video = await readFile(await makeJobVideo(root));
  const jpg = join(root, "cover.jpg");
  await promisify(execFile)(ffmpegBin(), [
    "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90", "-frames:v", "1", jpg,
  ]);
  cover = await readFile(jpg);
});

afterAll(async () => {
  receiver.close();
  receiver.closeAllConnections();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  gets.length = puts.length = events.length = retries = 0;
  retryStatus = 500;
  rejectUploads = rejectProgress = false;
  service = createJobServer("1.2.3", {
    RENDER_KEY: "test-key", ALLOW_HTTP: "1", WORK_ROOT: work, MAX_ASSET_BYTES: String(video.length),
  });
  endpoint = await listen(service.server);
});

afterEach(async () => {
  await service?.stop();
  restoreExecutor?.();
  restoreExecutor = undefined;
  vi.restoreAllMocks();
});

const fake: ComposeExecutor = {
  async run({ assetPaths, manifestPath, outputDir, onProgress }) {
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual({ version: 1 });
    expect(basename(assetPaths.as_1!)).toBe("as_1");
    onProgress(23);
    onProgress(24);
    const movie = join(outputDir, "video.mp4");
    const jpg = join(outputDir, "cover.jpg");
    await copyFile(assetPaths.as_1!, movie);
    await writeFile(jpg, cover);
    return { video: movie, cover: jpg };
  },
};

function composeRequest() {
  return {
    ...probeRequest(base), kind: "compose", manifest_url: base + "/manifest?" + query,
    output_urls: { video: base + "/video?" + query, cover: base + "/cover?" + query },
  };
}

async function submit(job: object, status = 202, auth = true) {
  const res = await fetch(endpoint + "/run", {
    method: "POST", body: JSON.stringify(job),
    headers: auth ? { "X-Render-Key": "test-key" } : {},
  });
  expect(res.status).toBe(status);
  if (status === 202) expect(await res.json()).toEqual({ accepted: true });
  else if (status === 400) expect(await res.json()).toMatchObject({ code: "bad_request" });
  else await res.body?.cancel();
}

async function health() {
  const res = await fetch(endpoint + "/healthz");
  expect(res.status).toBe(200);
  return res.json();
}

async function terminal(name: "done" | "failed", count = 1) {
  const final = () => events.filter(e => e.path !== "/cb/progress");
  await vi.waitFor(() => expect(final()).toHaveLength(count), { timeout: 10_000 });
  expect(await readdir(work)).toEqual([]);
  for (const { headers, body } of events) {
    const stamp = headers["x-studio-timestamp"];
    expect(stamp).toMatch(/^\d{13}$/);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-studio-signature"]).toBe(
      createHmac("sha256", token).update(stamp + ".").update(body).digest("hex"),
    );
    expect(JSON.parse(body.toString())).toMatchObject({ job_id: "作业-一", render_id: "r1" });
  }
  expect(final().map(e => e.path)).toEqual(Array(count).fill("/cb/" + name));
  return JSON.parse(final()[0]!.body.toString());
}

it("探测两秒视频，验证回调原始字节的签名，且不上传文件", async () => {
  expect(await health()).toEqual({ ok: true, version: "1.2.3", busy: 0 });
  await submit(probeRequest(base));
  expect(await terminal("done")).toMatchObject({
    kind: "probe", outputs: {},
    probe: {
      ...expectedVideo, bytes: video.length, comment: null,
      sha256: createHash("sha256").update(video).digest("hex"),
    },
    timings: { compose_ms: 0, upload_ms: 0, total_ms: expect.any(Number), download_ms: expect.any(Number) },
  });
  expect(gets).toEqual(["/source"]);
  expect(puts).toHaveLength(0);
});

it("合成只下载一次，按类型和长度上传，回调报告实际字节摘要并限频", async () => {
  restoreExecutor = registerComposeExecutor(fake);
  rejectProgress = true;
  await submit(composeRequest());
  const done = await terminal("done");
  expect(gets).toEqual(["/manifest", "/source"]);
  expect(done.kind).toBe("compose");
  expect(done.probe).toEqual({ ...expectedVideo, bytes: video.length, comment: null });
  expect(puts).toHaveLength(2);
  for (const [name, body, type] of [["video", video, "video/mp4"], ["cover", cover, "image/jpeg"]] as const) {
    const put = puts.find(p => p.path === "/" + name)!;
    expect(put.body.equals(body)).toBe(true);
    expect(put.headers["content-length"]).toBe(String(body.length));
    expect(put.headers["content-type"]).toBe(type);
    expect(done.outputs[name]).toEqual({ bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
  const progress = events.filter(e => e.path === "/cb/progress").map(e => JSON.parse(e.body.toString()));
  expect(progress.map(e => e.stage)).toEqual(["download", "compose", "upload"]);
  expect(progress[1].percent).toBe(23);
});

it("没有封面地址则跳过封面", async () => {
  restoreExecutor = registerComposeExecutor(fake);
  await submit({ ...composeRequest(), output_urls: { video: base + "/video" } });
  expect(Object.keys((await terminal("done")).outputs)).toEqual(["video"]);
  expect(puts.map(p => p.path)).toEqual(["/video"]);
});

it("拒绝缺密钥与非法地址的请求", async () => {
  await submit(probeRequest(base), 401, false);
  await submit(probeRequest("ftp://example.invalid"), 400);
  expect(gets).toHaveLength(0);
});

it.each([
  ["/missing", "download_failed", true],
  ["/redirect", "download_failed", true],
  ["/truncated", "download_failed", true],
  ["/large", "asset_too_large", false],
  ["/stall", "timeout", true],
] as const)("下载 %s 时只发一次请求并正确分类", async (path, code, retryable) => {
  await submit({ ...probeRequest(base), asset_urls: { as_1: base + path + "?" + query }, timeout_ms: 1500 });
  expect(await terminal("failed")).toMatchObject({ code, retryable });
  expect(events.some(e => e.path === "/cb/done")).toBe(false);
  for (const event of events) expect(event.body.toString()).not.toContain('"sha256"');
  expect(gets).toEqual([path]);
});

it("上传返回 500 时报告可重试失败", async () => {
  restoreExecutor = registerComposeExecutor(fake);
  rejectUploads = true;
  await submit(composeRequest());
  expect(await terminal("failed")).toMatchObject({ code: "upload_failed", retryable: true });
  expect(puts).toHaveLength(1);
});

it("没有注册执行器时明确报不支持", async () => {
  await submit(composeRequest());
  expect(await terminal("failed")).toMatchObject({ code: "unsupported_feature", retryable: false });
});

it("执行器异常与回调错误日志不泄露凭据、地址或路径", async () => {
  const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
  rejectProgress = true;
  restoreExecutor = registerComposeExecutor({
    async run() { throw new Error(base + "/source?" + query + token + "/private/outside"); },
  });
  await submit(composeRequest());
  const failure = await terminal("failed");
  expect(failure).toMatchObject({ code: "compose_failed", retryable: false });
  expect(logs[0]).toHaveBeenCalled();
  const visible = JSON.stringify([failure, logs.map(log => log.mock.calls)]);
  for (const secret of [base, query, token, "/private/outside"]) expect(visible).not.toContain(secret);
});

it.each(["done", "failed"] as const)("%s 失败后隔一秒、两秒再次签名通知", async event => {
  retries = 2;
  await submit(event === "done" ? probeRequest(base) : composeRequest());
  await terminal(event, 3);
  const times = events.filter(e => e.path === "/cb/" + event).map(e => e.time);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990);
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1990);
});

it("重复优先于满载，关闭时拒绝新作业并中止在途下载", async () => {
  const job = { ...probeRequest(base), asset_urls: { as_1: base + "/stall" } };
  await submit(job);
  await vi.waitFor(() => expect(gets).toEqual(["/stall"]));
  expect(await health()).toMatchObject({ busy: 1 });
  await submit(job, 409);
  await submit({ ...job, render_id: "r2" }, 429);
  retries = 1;
  const stopping = service!.stop();
  await submit(job, 503);
  await stopping;
  expect(await terminal("failed", 2)).toMatchObject({ code: "internal", retryable: true });
});

it("直接 /run 首次终态回调返回 404，第二次成功送达", async () => {
  retries = 1;
  retryStatus = 404;
  await submit(probeRequest(base));
  expect(await terminal("done", 2)).toMatchObject({ kind: "probe" });
  await vi.waitFor(async () => expect(await health()).toMatchObject({ busy: 0 }));
  expect(gets).toEqual(["/source"]);
});

it("暂存不执行，重复启动只下载一次，无需宿主查询即送达终态", async () => {
  const command = async (path: string, id = "current") => fetch(endpoint + path, {
    method: "POST",
    headers: {
      "X-Render-Key": "test-key", "X-Render-Attempt": id,
      "X-Render-Until": String(Date.now() + 900_000),
      "X-Render-By": String(Date.now() + (id === "old" ? -1 : 10_000)),
    },
    body: path === "/prepare" ? JSON.stringify(probeRequest(base)) : undefined,
  });
  expect((await command("/prepare")).status).toBe(202);
  expect((await command("/prepare", "old")).status).toBe(503);
  expect((await command("/advance", "old")).status).toBe(409);
  expect(gets).toEqual([]);
  await command("/advance");
  await command("/advance");
  const done = await terminal("done");
  await vi.waitFor(async () => {
    expect(await (await command("/status")).json()).toMatchObject({
      status: "sent", result: { event: "done", data: { kind: "probe", timings: done.timings } },
    });
  });
  expect(gets).toEqual(["/source"]);
  expect((await command("/deliver")).status).toBe(404);
});

it("只读查询不启动且已启动代次不可替换", async () => {
  const command = (path: string, generation: number) => fetch(endpoint + path, {
    method: "POST",
    headers: {
      "X-Render-Key": "test-key", "X-Render-Attempt": "attempt-" + generation,
      "X-Render-Generation": String(generation), "X-Render-By": String(Date.now() + 10_000),
      "X-Render-Until": String(Date.now() + 1_500_000),
    },
    body: path === "/prepare" ? JSON.stringify(probeRequest(base)) : undefined,
  });
  expect((await command("/prepare", 2)).status).toBe(202);
  expect((await command("/prepare", 1)).status).toBe(409);
  expect(await (await command("/status", 2)).json()).toEqual({ status: "prepared" });
  expect(gets).toEqual([]);
  expect((await command("/advance", 2)).status).toBe(200);
  expect((await command("/prepare", 3)).status).toBe(409);
  await vi.waitFor(async () => {
    expect(await (await command("/status", 2)).json()).toMatchObject({ status: "sent", result: { event: "done" } });
  });
  expect(gets).toEqual(["/source"]);
  await terminal("done");
});
