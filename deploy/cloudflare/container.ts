import type { Container, Env, RenderContext } from "./types.d.ts";

const origin = "http://localhost:8080";
const startupMs = 60_000;
const intervalMs = 30_000;
const graceMs = 30_000;
const defaultTimeoutMs = 1_800_000;

interface Job {
  deadline: number;
  killAt?: number;
}

function jobTimeout(env: Env): number {
  const ms = Number(env.JOB_TIMEOUT_MS);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= Number.MAX_SAFE_INTEGER - Date.now()
    ? ms : defaultTimeoutMs;
}

// 端口可能接受连接却不回包，超时必须覆盖读取健康响应体的过程。
async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("端口超时")), { once: true });
      }),
      run(controller.signal),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function busyCount(container: Container, ms: number): Promise<number | undefined> {
  try {
    return await bounded(ms, async signal => {
      const response = await container.getTcpPort(8080).fetch(origin + "/healthz", {
        signal, redirect: "manual",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const { busy } = await response.json() as { busy?: number };
      if (typeof busy === "number" && Number.isSafeInteger(busy) && busy >= 0) return busy;
    });
  } catch {
    // 启动中端口可能未监听，运行中探测失败也不能当成空闲。
  }
}

async function ready(container: Container): Promise<boolean> {
  const end = Date.now() + startupMs;
  let delay = 100;
  while (Date.now() < end) {
    if (await busyCount(container, Math.min(2_000, end - Date.now())) !== undefined) return true;
    const wait = Math.min(delay, end - Date.now());
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    delay = Math.min(delay * 2, 2_000);
  }
  return false;
}

async function cleanup({ container, storage }: RenderContext) {
  if (container.running) await container.destroy();
  await storage.delete("job");
  await storage.deleteAlarm();
}

async function schedule({ storage }: RenderContext, deadline: number) {
  await storage.setAlarm(Math.min(Date.now() + intervalMs, deadline));
}

export async function checkJob(ctx: RenderContext): Promise<void> {
  const { container, storage } = ctx;
  const job = await storage.get<Job>("job");
  if (!container.running || !job) return cleanup(ctx);
  if (job.killAt !== undefined) {
    if (Date.now() < job.killAt) return storage.setAlarm(job.killAt);
    return cleanup(ctx);
  }
  const remaining = job.deadline - Date.now();
  if (remaining > 0) {
    const busy = await busyCount(container, Math.min(remaining, 5_000));
    if (busy === 0) return cleanup(ctx);
    if (Date.now() < job.deadline) return schedule(ctx, job.deadline);
  }
  // 先安排强制回收，进程已退出或信号发送失败也不能丢掉后续清理。
  const killAt = Date.now() + graceMs;
  await storage.put<Job>("job", { ...job, killAt });
  await storage.setAlarm(killAt);
  if (container.running) container.signal(15);
}

function unavailable() {
  return new Response(null, { status: 503 });
}

function watch({ id, container }: RenderContext) {
  const render_id = id.name;
  void container.monitor().catch(() => {
    // 退出异常可能携带地址或参数，只输出固定分类。
    console.error({ render_id, reason: "容器异常退出" });
  });
}

export async function submit(ctx: RenderContext, env: Env, request: Request): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/run") {
    return new Response(null, { status: 404 });
  }
  const { container, storage } = ctx;
  const current = container.running ? await storage.get<Job>("job") : undefined;
  if (current && Date.now() >= current.deadline) {
    await checkJob(ctx);
    return unavailable();
  }
  if (!current) {
    // 预设兜底回收，防止启动或转发中断后容器一直空转。
    await storage.setAlarm(Date.now() + startupMs);
    if (!container.running) {
      // 上一个进程可能在回收闹钟前退出，旧时限不能用于新进程。
      await storage.delete("job");
      container.start({
        env: { RENDER_KEY: env.RENDER_KEY, PORT: "8080", MAX_JOBS: "1" },
        enableInternet: true,
      });
      watch(ctx);
    }
    if (!await ready(container)) {
      await cleanup(ctx);
      return unavailable();
    }
    // 收单响应丢失时，按可能已收单处理，交给健康检查回收。
    const deadline = Date.now() + jobTimeout(env);
    await storage.put<Job>("job", { deadline });
    await schedule(ctx, deadline);
  }

  const response = await bounded(10_000, signal => container.getTcpPort(8080).fetch(
    origin + "/run", new Request(request, { signal, redirect: "manual" }),
  ));
  // 只有新收单才重置时限。重复提交的 409 或参数错误均不延长已有作业。
  if (response.status === 202) {
    const deadline = Date.now() + jobTimeout(env);
    await storage.put<Job>("job", { deadline });
    await schedule(ctx, deadline);
  }
  return response;
}

export class RenderContainer {
  private readonly ctx: RenderContext;
  private readonly env: Env;
  private pending = Promise.resolve();

  constructor(ctx: RenderContext, env: Env) {
    this.ctx = ctx;
    this.env = env;
    // 对象重建时容器可能还在执行，原对象的监视器已失效。
    if (ctx.container.running) watch(ctx);
  }

  // DO 等待网络时可交错处理事件。串行化收单与回收，避免旧的空闲探测销毁刚收单的容器。
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  fetch(request: Request): Promise<Response> {
    return this.enqueue(() => submit(this.ctx, this.env, request)).catch(unavailable);
  }

  alarm(): Promise<void> {
    return this.enqueue(() => checkJob(this.ctx));
  }
}
