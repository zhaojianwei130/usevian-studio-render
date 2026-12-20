import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isAbsolute, relative, sep } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { JobError } from "./protocol.ts";

// 直接传输签名地址对应的原始字节，不解压、不重定向、不自动重试。
function request(url: string, options: http.RequestOptions) {
  const transport = url.startsWith("https:") ? https : http;
  const req = transport.request(url, options);
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on("error", reject);
    req.once("response", res => {
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(res);
      else {
        res.destroy();
        reject(new Error("传输失败"));
      }
    });
  });
  return { req, response };
}

// 即使没有 Content-Length 或使用分块传输，也必须在越界的块写盘前停止。
export async function saveDownload(source: Readable, path: string, limit: number, signal: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _, next) {
      bytes += chunk.length;
      if (bytes > limit) return next(new JobError("asset_too_large"));
      hash.update(chunk);
      next(null, chunk);
    },
  });
  await pipeline(source, meter, createWriteStream(path, { flags: "wx" }), { signal });
  return hash.digest("hex");
}

export async function download(url: string, path: string, limit: number, signal: AbortSignal) {
  try {
    const { req, response } = request(url, { method: "GET", signal });
    req.end();
    const source = await response;
    if (Number(source.headers["content-length"]) > limit) {
      source.destroy();
      throw new JobError("asset_too_large");
    }
    return await saveDownload(source, path, limit, signal);
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError("download_failed");
  }
}

export async function outputFile(outputDir: string, path: string) {
  try {
    const name = relative(outputDir, path);
    if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name)) {
      throw new JobError("compose_failed");
    }
    // outputDir 已使用工作根目录的真实路径，拒绝中间目录链接及硬链接。
    if (await realpath(path) !== path) throw new JobError("compose_failed");
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new JobError("compose_failed");
    return { path, bytes: info.size };
  } catch {
    throw new JobError("compose_failed");
  }
}

export async function upload(url: string, file: { path: string; bytes: number },
  contentType: string, signal: AbortSignal) {
  try {
    const { req, response } = request(url, {
      method: "PUT", signal,
      headers: { "Content-Type": contentType, "Content-Length": file.bytes },
    });
    const hash = createHash("sha256");
    const meter = new Transform({
      transform(chunk: Buffer, _, next) {
        hash.update(chunk);
        next(null, chunk);
      },
    });
    const sending = pipeline(createReadStream(file.path), meter, req, { signal });
    try {
      const [res] = await Promise.all([response, sending]);
      res.destroy();
      return { bytes: file.bytes, sha256: hash.digest("hex") };
    } finally {
      req.destroy();
      await sending.catch(() => {});
    }
  } catch {
    throw new JobError("upload_failed");
  }
}
