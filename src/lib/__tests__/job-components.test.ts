import { createHash, createHmac } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { probeForCallback } from "../../executor/local.ts";
import { signedCallback } from "../../jobs/callback.ts";
import { compose, registerComposeExecutor } from "../../jobs/executor.ts";
import { probe } from "../../jobs/probe.ts";
import { JobError, parseJob } from "../../jobs/protocol.ts";
import { outputFile, saveDownload } from "../../jobs/transfer.ts";
import { createJobServer } from "../../server/server.ts";
import { expectedVideo, makeJobVideo, probeRequest, query, token } from "./job-fixtures.ts";

const local = "https://127.0.0.1";
const request = probeRequest(local);
const composeJob = { ...request, kind: "compose", manifest_url: local, output_urls: { video: local } };

it("启动必须设置密钥，端口和并发限制必须有效", () => {
  expect(() => createJobServer("1", {})).toThrow("RENDER_KEY");
  expect(() => createJobServer("1", { RENDER_KEY: "x", PORT: "65536" })).toThrow();
  expect(() => createJobServer("1", { RENDER_KEY: "x", MAX_JOBS: "0" })).toThrow();
  expect(createJobServer("1", { RENDER_KEY: "x" }).port).toBe(8080);
});

it("探测只允许单资产，作业目录和资产文件名均不能越界", () => {
  for (const render_id of ["", ".", "../x", "a/b", "x".repeat(65)]) {
    expect(() => parseJob({ ...request, render_id }, false)).toThrow();
    expect(() => parseJob({ ...request, asset_urls: { [render_id]: local } }, false)).toThrow();
  }
  expect(() => parseJob({ ...request, asset_urls: {} }, false)).toThrow();
  expect(() => parseJob({ ...request, asset_urls: { a: local, b: local } }, false)).toThrow();
  const safe = parseJob({ ...request, asset_urls: { ["__proto__"]: local } }, false);
  expect(safe.asset_urls.__proto__).toBe(local + "/");
});

it("逐个检查地址，只有明确允许本地测试时才接受 HTTP", () => {
  const http = "http://127.0.0.1";
  for (const fields of [
    { asset_urls: { a: http } }, { callback_url: http }, { manifest_url: http },
    { output_urls: { video: http } }, { output_urls: { video: local, cover: http } },
  ]) {
    expect(() => parseJob({ ...composeJob, ...fields }, false)).toThrow();
    expect(parseJob({ ...composeJob, ...fields }, true).kind).toBe("compose");
  }
  expect(() => parseJob({ ...composeJob, output_urls: {} }, false)).toThrow();
  expect(() => parseJob({ ...composeJob, manifest_url: undefined }, false)).toThrow();
  expect(() => parseJob({ ...request, callback_url: "file:///tmp" }, true)).toThrow();
});

it("校验令牌字节数与超时上下界", () => {
  expect(parseJob(request, false).timeout_ms).toBe(900000);
  expect(parseJob({ ...request, timeout_ms: 1800000 }, false).timeout_ms).toBe(1800000);
  for (const timeout_ms of [0, -1, 1.5, "3", 1800001]) {
    expect(() => parseJob({ ...request, timeout_ms }, false)).toThrow();
  }
  expect(() => parseJob({ ...request, callback_token: token.slice(1) }, false)).toThrow();
});

it("回调按实际 UTF-8 字节签名，路径拼接保留基地址的查询串", async () => {
  const job = parseJob({ ...request, callback_url: local + "/cb/?" + query }, false);
  const req = signedCallback(job, "progress", { stage: "compose", percent: 25 });
  expect(req.url).toBe(local + "/cb/progress?" + query);
  expect(req.method).toBe("POST");
  expect(req.redirect).toBe("error");
  const bytes = Buffer.from(await req.arrayBuffer());
  const stamp = req.headers.get("X-Studio-Timestamp");
  expect(req.headers.get("X-Studio-Signature")).toBe(
    createHmac("sha256", token).update(Buffer.concat([Buffer.from(stamp + "."), bytes])).digest("hex"),
  );
  expect(JSON.parse(bytes.toString())).toEqual({
    job_id: request.job_id, render_id: request.render_id, stage: "compose", percent: 25,
  });
});

it("未注册及执行器异常仅传递约定的错误码", async () => {
  const input = {
    manifestPath: "", assetPaths: {}, outputDir: "", signal: new AbortController().signal,
    onProgress() {},
  };
  await expect(compose(input)).rejects.toMatchObject({ code: "unsupported_feature" });
  for (const code of ["invalid_manifest", "unsupported_feature", "unexpected"]) {
    const restore = registerComposeExecutor({ async run() { throw { code, message: token + query }; } });
    try {
      const failure = await compose(input).catch((error: JobError) => error);
      expect(failure).toBeInstanceOf(JobError);
      const payload = (failure as JobError).payload();
      expect(payload).toMatchObject({ code: code === "unexpected" ? "compose_failed" : code, retryable: false });
      expect(payload.message).not.toContain(token);
      expect(payload.message).not.toContain(query);
    } finally {
      restore();
    }
  }
});

it("按原始字节计算下载摘要，分块边界不影响落盘内容和摘要", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-digest-"));
  try {
    const bytes = Buffer.from([0, 0xff, 0x80, 13, 10, 0xe4, 0xb8, 0xad]);
    const expected = createHash("sha256").update(bytes).digest("hex");
    const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 6), bytes.subarray(6)];
    for (const parts of [[bytes], chunks]) {
      const path = join(root, "asset-" + parts.length);
      const digest = await saveDownload(Readable.from(parts), path, bytes.length, new AbortController().signal);
      expect(digest).toBe(expected);
      expect(await readFile(path)).toEqual(bytes);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("下载流中断时拒绝返回前缀的摘要", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-interrupted-"));
  try {
    async function* interrupted() {
      yield Buffer.from("ab");
      throw new Error("下载中断");
    }
    await expect(saveDownload(Readable.from(interrupted()), join(root, "asset"), 4, new AbortController().signal))
      .rejects.toThrow("下载中断");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("流式写入允许刚好达限，拒绝分块超限和覆盖已有文件", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "job-stream-")));
  try {
    const path = join(root, "asset");
    const source = () => Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
    const { signal } = new AbortController();
    await saveDownload(source(), path, 4, signal);
    expect(await outputFile(root, path)).toEqual({ path, bytes: 4 });
    await expect(saveDownload(source(), path, 4, signal)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(path, "utf8")).toBe("abcd");
    await expect(saveDownload(source(), join(root, "other"), 3, signal))
      .rejects.toMatchObject({ code: "asset_too_large" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("探测无扩展名的真实素材，阻止把输出目录外的文件作为产物", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-local-"));
  try {
    const source = await makeJobVideo(root);
    const bytes = (await stat(source)).size;
    expect(await probe(source, new AbortController().signal)).toEqual({ ...expectedVideo, bytes });
    expect(await probeForCallback(source, new AbortController().signal)).toEqual({
      ...expectedVideo, bytes, comment: null,
    });
    const out = join(root, "out");
    await mkdir(out);
    const link = join(out, "movie");
    await symlink(source, link);
    await expect(outputFile(out, source)).rejects.toThrow();
    await expect(outputFile(out, link)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("回调按 UTF-8 字节截断容器注释，保留刚好达限的原文且不拆分字符", async () => {
  const prefix = "中".repeat(21845); // 65535 字节，只剩一个字节。
  for (const [original, expected] of [[prefix + " ", prefix + " "], [prefix + "🎬尾", prefix]] as const) {
    const root = await mkdtemp(join(tmpdir(), "job-comment-"));
    try {
      const source = await makeJobVideo(root, original);
      const metadata = await probeForCallback(source, new AbortController().signal);
      const done = signedCallback(parseJob(request, false), "done", { kind: "probe", probe: metadata });
      expect((await done.json()).probe.comment).toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
