// 作业服务 + 真实合成执行器的端到端测试：下载清单与素材 → 合成 → PUT 上传 → 签名回调。
// 两条任务线（作业服务、清单适配）分开开发，这里验证总负责人接起来以后整条链路是通的。
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { registerComposeExecutor } from "../../jobs/executor.ts";
import { createJobServer } from "../../server/server.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { fixture } from "./manifest-fixtures.ts";

const run = promisify(execFile);
const token = "e2e-only-callback-token".repeat(2);
const metadata = { provider: "服务方", content_id: "id1", label: "人工智能生成" };
const files: Record<string, Buffer> = {};
const uploads: Record<string, Buffer> = {};
const callbacks: { path: string; body: Buffer; ts: string; sig: string }[] = [];
let dir: string;
let base: string;
let done: (() => void) | undefined;

const receiver = createServer(async (req, res) => {
  const path = req.url!.split("?")[0]!;
  const body = await buffer(req);
  if (req.method === "GET" && files[path]) return res.end(files[path]);
  if (req.method === "PUT") {
    uploads[path] = body;
    return res.end();
  }
  if (req.method === "POST" && path.startsWith("/cb/")) {
    callbacks.push({
      path,
      body,
      ts: String(req.headers["x-studio-timestamp"]),
      sig: String(req.headers["x-studio-signature"]),
    });
    res.end();
    if (path === "/cb/done" || path === "/cb/failed") done?.();
    return;
  }
  res.writeHead(404).end();
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "render-e2e-"));
  await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180", "-frames:v", "1", join(dir, "red.png")]);
  await run(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=320x180:d=1:r=30",
    "-pix_fmt", "yuv420p", "-c:v", "libx264", join(dir, "blue.mp4"),
  ]);
  files["/red"] = await readFile(join(dir, "red.png"));
  files["/blue"] = await readFile(join(dir, "blue.mp4"));
  const manifest = fixture(360, 640);
  manifest.aigc.metadata = metadata;
  manifest.assets = { red: manifest.assets.red!, blue: manifest.assets.blue! };
  files["/manifest"] = Buffer.from(JSON.stringify(manifest));
  receiver.listen(0, "127.0.0.1");
  await new Promise((r) => receiver.once("listening", r));
  const address = receiver.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  receiver.close();
  await rm(dir, { recursive: true, force: true });
});

it("真实执行器经作业服务出片，上传的成片与回调摘要一致，签名可验证", async () => {
  const restore = registerComposeExecutor(composeExecutor);
  const service = createJobServer("test", {
    RENDER_KEY: "k",
    ALLOW_HTTP: "1",
    WORK_ROOT: join(dir, "jobs"),
  });
  service.server.listen(0, "127.0.0.1");
  await new Promise((r) => service.server.once("listening", r));
  const address = service.server.address();
  const svc = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  try {
    const finished = new Promise<void>((r) => (done = r));
    const res = await fetch(svc + "/run", {
      method: "POST",
      headers: { "X-Render-Key": "k", "content-type": "application/json" },
      body: JSON.stringify({
        job_id: "job_e2e",
        render_id: "r_e2e",
        kind: "compose",
        manifest_url: base + "/manifest?sig=x",
        asset_urls: { red: base + "/red?sig=x", blue: base + "/blue?sig=x" },
        output_urls: { video: base + "/out/video.mp4?sig=x", cover: base + "/out/cover.jpg?sig=x" },
        callback_url: base + "/cb",
        callback_token: token,
      }),
    });
    expect(res.status).toBe(202);
    await finished;

    const final = callbacks.find((c) => c.path === "/cb/done" || c.path === "/cb/failed")!;
    expect(final.path).toBe("/cb/done");
    const expected = createHmac("sha256", token).update(final.ts + ".").update(final.body).digest("hex");
    expect(final.sig).toBe(expected);

    const body = JSON.parse(final.body.toString());
    const video = uploads["/out/video.mp4"]!;
    expect(body.outputs.video.sha256).toBe(createHash("sha256").update(video).digest("hex"));
    expect(body.outputs.video.bytes).toBe(video.length);
    expect(uploads["/out/cover.jpg"]!.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    // 规范：两场景 1000 + 1000、淡化 400 → T = 1600 毫秒，N = 48 帧
    expect(body.probe).toMatchObject({
      comment: JSON.stringify(metadata),
      width: 360, height: 640, fps: 30, duration_ms: 1600, audio_sample_rate: 48000,
      color: { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "tv" }, hdr: false,
    });

    await writeFile(join(dir, "uploaded.mp4"), video);
    const { stdout } = await run(ffprobeBin(), [
      "-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", join(dir, "uploaded.mp4"),
    ]);
    expect(Number(stdout.trim())).toBe(48);
  } finally {
    restore();
    await service.stop();
  }
}, 180_000);
