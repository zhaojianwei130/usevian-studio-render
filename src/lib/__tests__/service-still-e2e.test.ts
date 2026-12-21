// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { createJobServer } from "../../server/server.ts";
import * as pngText from "../png-text.ts";
import { probeRequest, token } from "./job-fixtures.ts";
import { stillAssets, stillManifest } from "./still-fixtures.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地测试服务未监听");
  return "http://127.0.0.1:" + address.port;
}

it("静态图经 /run 上传，长度和摘要匹配，签名覆盖文件回读的原文", async () => {
  const dir = await mkdtemp(join(tmpdir(), "still-e2e-"));
  const service = createJobServer("test", { RENDER_KEY: "k", ALLOW_HTTP: "1", WORK_ROOT: join(dir, "jobs") });
  const files = new Map<string, Buffer>();
  const gets: string[] = [];
  const puts: { path: string; body: Buffer; type?: string; length?: string }[] = [];
  const final = Promise.withResolvers<{ path: string; body: Buffer; ts: string; sig: string }>();
  const receiver = createServer(async (req, res) => {
    const path = req.url!;
    if (req.method === "GET") {
      gets.push(path);
      if (!files.has(path)) return res.writeHead(404).end();
      return res.end(files.get(path));
    }
    const body = await buffer(req);
    if (req.method === "PUT") {
      puts.push({ path, body, type: req.headers["content-type"], length: req.headers["content-length"] });
    } else if (req.method === "POST" && (path === "/cb/done" || path === "/cb/failed")) {
      final.resolve({ path, body, ts: String(req.headers["x-studio-timestamp"]), sig: String(req.headers["x-studio-signature"]) });
    }
    res.end();
  });
  // 在编码端加入无语义的空白，让照抄清单和实际读回产生可区分的签名内容。
  const write = pngText.writeAigc;
  const writer = vi.spyOn(pngText, "writeAigc").mockImplementationOnce((png, json) => write(png, json + "\n"));
  try {
    const base = await listen(receiver);
    const url = await listen(service.server);
    const manifest = stillManifest();
    manifest.audio.voice.push({ asset: "tone", start_ms: 0, gain_db: 0 });
    files.set("/manifest", Buffer.from(JSON.stringify(manifest)));
    for (const [id, path] of Object.entries(await stillAssets(dir))) files.set("/" + id, await readFile(path));
    const job = {
      ...probeRequest(base), kind: "still", manifest_url: base + "/manifest",
      asset_urls: { red: base + "/red", mark: base + "/mark", tone: base + "/tone" },
      output_urls: { image: base + "/out?sig=x" }, still: { format: "png" },
    };
    const post = (payload: object) => fetch(url + "/run", {
      method: "POST", headers: { "X-Render-Key": "k", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const bad = await post({ ...job, extra: true });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "bad_request" });
    expect((await post(job)).status).toBe(202);
    const callback = await final.promise;
    expect(callback.path).toBe("/cb/done");
    expect(callback.sig).toBe(createHmac("sha256", token).update(callback.ts + ".").update(callback.body).digest("hex"));
    expect(gets.sort()).toEqual(["/manifest", "/mark", "/red"]);
    expect(puts).toHaveLength(1);
    const png = puts[0]!.body;
    expect(puts[0]).toMatchObject({ path: "/out?sig=x", type: "image/png", length: String(png.length) });
    const comment = pngText.readAigc(png);
    expect(comment).toBe(JSON.stringify(manifest.aigc.metadata) + "\n");
    const body = JSON.parse(callback.body.toString());
    expect(body.kind).toBe("still");
    expect(body.outputs).toEqual({ image: { bytes: png.length, sha256: createHash("sha256").update(png).digest("hex") } });
    expect(body.probe).toEqual({
      width: 320, height: 180, bytes: png.length, comment, fps: null, duration_ms: null,
      video_codec: null, audio_codec: null, audio_sample_rate: null, hdr: null, color: null,
    });
  } finally {
    writer.mockRestore();
    await service.stop();
    receiver.close();
    receiver.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
});
