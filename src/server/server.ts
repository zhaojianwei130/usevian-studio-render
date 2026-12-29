import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { callback, type Delivery, type Terminal } from "../jobs/callback.ts";
import { JobError, parseJob, startClockSkewMs, startReserveMs, type Job } from "../jobs/protocol.ts";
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
  const execution = createExecution(active, (job, until) => runJob(job, limits, shutdown.signal, until),
    (job, result, until) => callback(job, result.event, result.data, until));

  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      return reply(res, 200, { ok: true, version, busy: active.size });
    }
    if (req.method !== "POST" || !["/run", "/prepare", "/advance", "/status"].includes(req.url ?? "")) {
      return reply(res, 404, {});
    }
    if (shutdown.signal.aborted) return reply(res, 503, {});
    const supplied = Buffer.from(req.headers["x-render-key"]?.toString() ?? "");
    if (key.length !== supplied.length || !timingSafeEqual(key, supplied)) return reply(res, 401, {});

    const headers = new Headers();
    for (const name of req.url === "/prepare" ? ["attempt", "generation", "until", "by"] : ["attempt"]) {
      const value = req.headers["x-render-" + name];
      if (typeof value === "string") headers.set("x-render-" + name, value);
    }
    if (req.url !== "/run" && req.url !== "/prepare") {
      const report = execution.command(req.url!, headers);
      return report ? reply(res, 200, report) : reply(res, 409, {});
    }
    let job;
    try {
      job = parseJob(await readBody(req), allowHttp);
    } catch (error) {
      return reply(res, 400, { code: "bad_request", message: error instanceof Error ? error.message : "请求无效" });
    }
    // 读取请求体期间也可能收到关停信号。检查和占位之间不能让出事件循环。
    if (shutdown.signal.aborted) return reply(res, 503, {});
    const id = job.render_id;
    if (req.url === "/prepare") {
      const status = req.aborted ? 503 : execution.prepare(job, headers);
      return reply(res, status, status === 202 ? { accepted: true } : {});
    }
    if (active.has(id) || execution.occupied()) return reply(res, 409, {});
    if (active.size >= maxJobs) return reply(res, 429, {});
    reply(res, 202, { accepted: true });
    const running = runJob(job, limits, shutdown.signal)
      .then(async result => { await callback(job, result.event, result.data); })
      .catch(() => console.error("作业通知异常", id))
      .finally(() => { active.delete(id); });
    active.set(id, running);
  });

  async function stop() {
    execution.dispose();
    shutdown.abort(new JobError("internal"));
    await Promise.all(active.values());
    server.close();
    server.closeAllConnections();
  }

  return { server, port, stop };
}

// 生产端口和宿主故障测试共用此状态机。只有执行和发送依赖外部 I/O。
export function createExecution(
  active: Map<string, Promise<void>>,
  run: (job: Job, until: number) => Promise<Terminal>,
  send: (job: Job, result: Terminal, until: number) => Promise<Delivery>,
) {
  interface Entry {
    attempt: string;
    generation: number;
    job: Job;
    until: number;
    status: "prepared" | "running" | "sending" | Delivery;
    result?: Terminal;
  }
  let current: Entry | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function prepare(job: Job, headers: Headers) {
    const attempt = headers.get("x-render-attempt");
    const generation = Number(headers.get("x-render-generation"));
    const until = Number(headers.get("x-render-until"));
    const by = Number(headers.get("x-render-by"));
    if (!attempt || !Number.isSafeInteger(generation) || generation < 0 ||
        !Number.isSafeInteger(until) || until <= Date.now() || !Number.isSafeInteger(by) || by <= Date.now()) {
      return 503;
    }
    // 没带代次的旧宿主按零处理。正文读完再比较，比较与占位之间不让出事件循环。
    if (current && (current.status !== "prepared" || generation <= current.generation)) return 409;
    if (active.size) return 429;
    current = { job, attempt, generation, until, status: "prepared" };
    clearTimeout(expiry);
    expiry = setTimeout(() => {
      // 长作业可以继续执行，但不能留用已经过期的通知凭据。
      job.callback_url = job.callback_token = "";
    }, until - Date.now());
    return 202;
  }

  function command(path: string, headers: Headers) {
    const entry = current;
    if (!entry || headers.get("x-render-attempt") !== entry.attempt) return;
    const { job, until } = entry;
    // 即使容器时钟落后，宿主核实未启动时也必须已经关闭作业启动窗口。
    const startBy = until - startReserveMs - startClockSkewMs;
    if (path === "/advance" && entry.status === "prepared" && Date.now() < startBy) {
      entry.status = "running";
      active.set(job.render_id, run(job, until)
        .catch((): Terminal => ({ event: "failed", data: new JobError("internal").payload() }))
        .then(async result => {
          // 立即回调。即使下一次查询前进程退出，调用方也有机会先收到真实终态。
          entry.result = result;
          entry.status = "sending";
          entry.status = await send(job, result, until).catch(() => "exhausted" as const);
          active.delete(job.render_id);
        }));
    }
    return { status: entry.status, result: entry.result };
  }

  return { prepare, command, occupied: () => !!current, dispose: () => clearTimeout(expiry) };
}
