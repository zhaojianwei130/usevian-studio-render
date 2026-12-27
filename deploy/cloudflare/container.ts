import { updateSlot, type Slot } from "./slots.ts";
import type { Container, Env, InstanceType, RenderContext } from "./types.d.ts";

const origin = "http://localhost:8080";
const startupMs = 60_000;
const forwardMs = 10_000;
const intervalMs = 30_000;
// SIGTERM 之后 Node 还要等子进程退出、清理目录并送出终态回调（最坏约 61 秒加在途进度最多 5 秒），
// 宽限必须覆盖这段时间，否则调用方收不到最终结果。src/jobs/callback.ts 的预算变了要同步核对。
export const graceMs = 90_000;
const defaultTimeoutMs = 1_800_000;
const instanceTypes: readonly InstanceType[] = [
  "lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4",
];

interface Job {
  deadline: number;
  killAt?: number;
}

function instanceType(env: Env): InstanceType {
  if (env.INSTANCE_TYPE === undefined) return "standard-3";
  const instance = instanceTypes.find(name => name === env.INSTANCE_TYPE);
  if (instance) return instance;
  console.warn({ reason: "INSTANCE_TYPE 无效，回退到 standard-3" });
  return "standard-3";
}

function jobTimeout(env: Env): number {
  const ms = Number(env.JOB_TIMEOUT_MS);
  const max = Number.MAX_SAFE_INTEGER - Date.now() - startupMs - forwardMs - graceMs;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= max ? ms : defaultTimeoutMs;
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

async function cleanup({ container, storage }: RenderContext, env: Env) {
  if (container.running) await container.destroy();
  // 闹钟唤醒时对象可能已经重建，从持久化记录找回本次启动的名额。
  const slot = await storage.get<Slot>("slot");
  if (slot) {
    await updateSlot(env, slot);
    await storage.delete("slot");
  }
  await storage.delete("job");
  await storage.deleteAlarm();
}

// 续租最多等一个转发时长。协调者按 revision 只接受更新的续租，等待超时后迟到的请求也不会覆盖后来的结果。
async function renew({ storage }: RenderContext, env: Env, slot: Slot, expiresAt: number, deadline = Infinity) {
  const revision = (await storage.get<number>("revision") ?? 0) + 1;
  await storage.put("revision", revision);
  // 读写版本也会耗时，发请求前再计算剩余时间，避免续租占住关停闹钟的队列。
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  return bounded(Math.min(forwardMs, remaining), () => updateSlot(env, slot, expiresAt, revision));
}

async function schedule({ storage }: RenderContext, deadline: number) {
  await storage.setAlarm(Math.min(Date.now() + intervalMs, deadline));
}

export async function checkJob(ctx: RenderContext, env: Env): Promise<void> {
  const { container, storage } = ctx;
  const job = await storage.get<Job>("job");
  if (!container.running || !job) return cleanup(ctx, env);
  if (job.killAt !== undefined) {
    if (Date.now() < job.killAt) return storage.setAlarm(job.killAt);
    return cleanup(ctx, env);
  }
  const remaining = job.deadline - Date.now();
  if (remaining > 0) {
    const busy = await busyCount(container, Math.min(remaining, 5_000));
    if (busy === 0) return cleanup(ctx, env);
    if (Date.now() < job.deadline) return schedule(ctx, job.deadline);
  }
  // 先安排强制回收，进程已退出或信号发送失败也不能丢掉后续清理。
  const killAt = Date.now() + graceMs;
  await storage.put<Job>("job", { ...job, killAt });
  await storage.setAlarm(killAt);
  if (container.running) container.signal(15);
  // 名额要覆盖到强制回收为止。升级前按旧宽限算的租约在这里补齐；先发信号，续租等待不推迟关停，失败只记录警告。
  const slot = await storage.get<Slot>("slot");
  if (slot && !await renew(ctx, env, slot, killAt).catch(() => false)) {
    console.warn({ render_id: slot.renderId, reason: "关停前名额过期时间更新失败" });
  }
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
    await checkJob(ctx, env);
    return unavailable();
  }
  let slot = await storage.get<Slot>("slot");
  if (current) {
    // 复用运行中的容器时，同名再次提交可能被收单。先把名额延到新作业的最晚结束时间，
    // 续不上就不转发：此时还没收单，返回可重试的状态，不能让新作业在名额过期后继续运行。
    if (!slot) return unavailable();
    // 续租本身最多等一个转发时长，预留里再算一份，转发和收单后的截止时间都落在租期内；
    // 时限配置可能已调小，预留也不能短于在途作业自己的回收时间。
    const expiresAt = Math.max(Date.now() + 2 * forwardMs + jobTimeout(env), current.deadline) + graceMs;
    const extended = await renew(ctx, env, slot, expiresAt, current.deadline).catch(() => undefined);
    // 即使续租成功，回包也可能先于已经到期的定时器被处理。
    if (Date.now() >= current.deadline) {
      await checkJob(ctx, env);
      return unavailable();
    }
    if (extended === undefined) return unavailable();
    if (!extended) return new Response(null, { status: 429 });
  } else {
    const renderId = ctx.id.name;
    if (!renderId) return unavailable();
    slot = { renderId, token: crypto.randomUUID() };
    // 先记录本次申请。即使协调者已发放但响应丢失，闹钟也能按原标识归还。
    await storage.setAlarm(Date.now() + startupMs);
    await storage.delete("job");
    await storage.put("slot", slot);
    // 先覆盖冷启动和等候收单的时间，收到 202 后再按实际截止时间校准。
    const expiresAt = Date.now() + startupMs + forwardMs + jobTimeout(env) + graceMs;
    if (!await updateSlot(env, slot, expiresAt)) {
      // 对象可能在上次启动途中重建，不能让尚未收单的进程失去回收闹钟。
      if (!container.running) {
        await storage.delete("slot");
        await storage.deleteAlarm();
      }
      return new Response(null, { status: 429 });
    }
    try {
      if (!container.running) {
        container.start({
          image: container.images.base,
          instance: instanceType(env),
          env: { RENDER_KEY: env.RENDER_KEY, PORT: "8080", MAX_JOBS: "1" },
          enableInternet: true,
        });
        watch(ctx);
      }
    } catch {
      await cleanup(ctx, env);
      return unavailable();
    }
    if (!await ready(container)) {
      await cleanup(ctx, env);
      return unavailable();
    }
    // 收单响应丢失时，按可能已收单处理，交给健康检查回收。
    const deadline = Date.now() + jobTimeout(env);
    await storage.put<Job>("job", { deadline });
    await schedule(ctx, deadline);
  }

  const response = await bounded(forwardMs, signal => container.getTcpPort(8080).fetch(
    origin + "/run", new Request(request, { signal, redirect: "manual" }),
  ));
  // 只有新收单才重置时限。重复提交的 409 或参数错误均不延长已有作业，名额也收回到原作业的回收时间。
  const deadline = response.status === 202 ? Date.now() + jobTimeout(env) : current?.deadline;
  if (response.status === 202) {
    await storage.put<Job>("job", { deadline: deadline! });
    await schedule(ctx, deadline!);
  }
  // 校准只会缩短转发前预留的租期，失败时名额仍覆盖作业，记录警告即可；
  // 已收单时不能因协调者暂时不可用把 202 改成可重试的 503。
  if (slot && deadline !== undefined) {
    if (!await renew(ctx, env, slot, deadline + graceMs, deadline).catch(() => false)) {
      console.warn({ render_id: slot.renderId, reason: "收单后名额过期时间更新失败" });
    }
    // 闹钟与收单串行，校准到期时直接关停。关停异常交给已安排的闹钟处理，保留容器原响应。
    if (Date.now() >= deadline) {
      await checkJob(ctx, env).catch(() => {
        console.warn({ render_id: slot.renderId, reason: "收单后到期关停失败" });
      });
    }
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
    return this.enqueue(() => checkJob(this.ctx, this.env));
  }
}
