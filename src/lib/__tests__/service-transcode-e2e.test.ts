import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { probe } from "../../jobs/probe.ts";
import { createJobServer } from "../../server/server.ts";
import { makeJobVideo, probeRequest, query, token } from "./job-fixtures.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法取得本地端口");
  return "http://127.0.0.1:" + address.port;
}

it("经 /run 转码只下载源视频，上传视频和封面，签名回调报告实际上传成片", async () => {
  const root = await mkdtemp(join(tmpdir(), "transcode-http-"));
  const work = join(root, "jobs");
  const service = createJobServer("test", { RENDER_KEY: "k", ALLOW_HTTP: "1", WORK_ROOT: work });
  const gets: string[] = [];
  const uploads = new Map<string, { bytes: Buffer; type?: string }>();
  const final = Promise.withResolvers<{ path: string; body: Buffer; stamp: string; signature: string }>();
  let source: Buffer;
  const receiver = createServer(async (req, res) => {
    const path = req.url!;
    if (req.method === "GET") {
      gets.push(path);
      return res.end(source);
    }
    const body = await buffer(req);
    if (req.method === "PUT") {
      uploads.set(path, { bytes: body, type: req.headers["content-type"] });
      return res.end();
    }
    if (req.method === "POST" && path.startsWith("/cb/")) {
      if (path !== "/cb/progress") final.resolve({
        path, body, stamp: String(req.headers["x-studio-timestamp"]),
        signature: String(req.headers["x-studio-signature"]),
      });
      return res.end();
    }
    res.writeHead(404).end();
  });
  try {
    const base = await listen(receiver);
    const endpoint = await listen(service.server);
    const comment = '  {"AIGC":"保留原文"}\n';
    source = await readFile(await makeJobVideo(root, comment));
    const job = {
      ...probeRequest(base), kind: "transcode", asset_urls: { source: base + "/source?" + query },
      output_urls: { video: base + "/video?" + query, cover: base + "/cover?" + query },
      transcode: { width: 192, height: 256, fit: "blur_fill", fps: 20, trim_ms: 1000,
        video_max_kbps: 2000, crf: 20, audio_kbps: 96, cover_at_ms: 300 },
    };
    const post = (body: object) => fetch(endpoint + "/run", {
      method: "POST", headers: { "X-Render-Key": "k", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const invalid = await post({ ...job, manifest_url: base + "/manifest" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "bad_request" });
    const accepted = await post(job);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });

    const { path, body, stamp, signature } = await final.promise;
    expect(path).toBe("/cb/done");
    expect(signature).toBe(createHmac("sha256", token).update(stamp + ".").update(body).digest("hex"));
    expect(gets).toEqual(["/source?" + query]);
    expect(uploads.size).toBe(2);
    const done = JSON.parse(body.toString());
    expect(done).toMatchObject({ kind: "transcode", job_id: job.job_id, render_id: job.render_id });
    for (const name of ["video", "cover"]) {
      const file = uploads.get("/" + name + "?" + query)!;
      expect(file.type).toBe(name === "video" ? "video/mp4" : "image/jpeg");
      expect(done.outputs[name]).toEqual({
        bytes: file.bytes.length, sha256: createHash("sha256").update(file.bytes).digest("hex"),
      });
      if (name === "cover") expect(file.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    }
    const uploaded = join(root, "uploaded.mp4");
    await writeFile(uploaded, uploads.get("/video?" + query)!.bytes);
    expect(done.probe).toMatchObject({ width: 192, height: 256, fps: 20, duration_ms: 1000 });
    expect(done.probe).toEqual({ ...await probe(uploaded, new AbortController().signal), comment });
    expect(await readdir(work)).toEqual([]);
  } finally {
    await service.stop();
    receiver.close();
    receiver.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
});
