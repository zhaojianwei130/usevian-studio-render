import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { JobError, parseJob } from "../jobs/protocol.ts";
import { runJob } from "../jobs/run.ts";

function positive(raw: string | undefined, fallback: number) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("服务限额或端口无效");
  return value;
}

function reply(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) {
      req.resume();
      throw new Error("请求体超过 1 MiB");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("JSON 无效");
  }
}

export function createJobServer(version: string, env: NodeJS.ProcessEnv = process.env) {
  if (!env.RENDER_KEY?.trim()) throw new Error("必须设置 RENDER_KEY");
  const key = Buffer.from(env.RENDER_KEY);
  const port = positive(env.PORT, 8080);
  if (port > 65535) throw new Error("端口无效");
  const maxJobs = positive(env.MAX_JOBS, 1);
  const limits = {
    workRoot: env.WORK_ROOT || "/tmp/jobs",
    maxAssetBytes: positive(env.MAX_ASSET_BYTES, 2 * 1024 ** 3),
  };
  const allowHttp = env.ALLOW_HTTP === "1";
  const active = new Map<string, Promise<void>>();
  const shutdown = new AbortController();
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      return reply(res, 200, { ok: true, version, busy: active.size });
    }
    if (req.method !== "POST" || req.url !== "/run") return reply(res, 404, {});
    if (shutdown.signal.aborted) return reply(res, 503, {});
    const supplied = Buffer.from(req.headers["x-render-key"]?.toString() ?? "");
    if (key.length !== supplied.length || !timingSafeEqual(key, supplied)) return reply(res, 401, {});

    let job;
    try {
      job = parseJob(await readBody(req), allowHttp);
    } catch (error) {
      return reply(res, 400, { code: "bad_request", message: error instanceof Error ? error.message : "请求无效" });
    }
    // 读取请求体期间也可能收到关停信号。检查和占位之间不能让出事件循环。
    if (shutdown.signal.aborted) return reply(res, 503, {});
    const id = job.render_id;
    if (active.has(id)) return reply(res, 409, {});
    if (active.size >= maxJobs) return reply(res, 429, {});
    reply(res, 202, { accepted: true });
    const running = runJob(job, limits, shutdown.signal)
      .catch(() => console.error("作业通知异常", id))
      .finally(() => { active.delete(id); });
    active.set(id, running);
  });

  async function stop() {
    shutdown.abort(new JobError("internal"));
    await Promise.all(active.values());
    server.close();
    server.closeAllConnections();
  }

  return { server, port, stop };
}
