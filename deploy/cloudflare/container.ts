import { parseJob, startClockSkewMs } from "../../src/jobs/protocol.ts";
import { type Admission, bounded, unknown, decisionMs, dispatchHeader, respondBy, unavailable } from "./admission.ts";
import { addressMs, graceMs, checkReceipt, duplicate, receipt, type Receipt } from "./receipt.ts";
import { updateSlot, type Slot } from "./slots.ts";
import type { Container, Env, InstanceType, RenderContext } from "./types.d.ts";

// 仅本机端到端脚本的临时 Wrangler 配置在打包时定义。请求头和运行时变量都不能放宽生产校验。
declare const __RENDER_LOCAL_E2E__: boolean;
const localHttp = typeof __RENDER_LOCAL_E2E__ !== "undefined" && __RENDER_LOCAL_E2E__ === true;

const origin = "http://localhost:8080";
const startupMs = 60_000;
const forwardMs = 10_000;
const intervalMs = 30_000;
export { graceMs };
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

async function ready(container: Container, end: number): Promise<boolean> {
  let delay = 100;
  while (Date.now() < end) {
    if (await busyCount(container, Math.min(2_000, end - Date.now())) !== undefined) return true;
    const wait = Math.min(delay, end - Date.now());
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    delay = Math.min(delay * 2, 2_000);
  }
  return false;
}

const exitWatches = new WeakMap<RenderContext, { reclaiming: boolean; reported: boolean }>();

async function release(ctx: RenderContext, env: Env, saved?: Receipt) {
  const { container, storage } = ctx;
  if (container.running) {
    // destroy 可能先触发监视器再返回。只有销毁前已取得终态才是正常回收，
    // 不能等退出后再查回执，否则强杀后补写的 internal 会掩盖真正的异常。
    const exit = saved?.result && exitWatches.get(ctx);
    if (exit) exit.reclaiming = true;
    try {
      await bounded(forwardMs, () => container.destroy());
    } catch (error) {
      if (exit) exit.reclaiming = false;
      throw error;
    }
  }
  // 闹钟唤醒时对象可能已经重建，从持久化记录找回本次启动的名额。
  const slot = await storage.get<Slot>("slot");
  if (slot) {
    // 若归还确认丢失，下次先完成归还，不再用这个标识申请。
    if (!slot.releasing) await storage.put("slot", { ...slot, releasing: true });
    await bounded(forwardMs, () => updateSlot(env, slot));
    await storage.delete("slot");
  }
  await storage.delete("job");
}

async function cleanup(ctx: RenderContext, env: Env) {
  await release(ctx, env);
  await ctx.storage.deleteAlarm();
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
  const saved = await storage.get<Receipt>("receipt");
  if (saved) return checkReceipt(ctx, env, saved, () => release(ctx, env, saved));
  // 升级前的记录没有回调凭据，保留原有健康检查和关停宽限。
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

function watch(ctx: RenderContext, exit = { reclaiming: false, reported: false }) {
  const render_id = ctx.id.name;
  // 每次启动都换一份状态。旧监视器可能在下一轮收单后才收到退出通知。
  exitWatches.set(ctx, exit);
  void ctx.container.monitor().catch(() => {
    if (exit.reclaiming || exit.reported) return;
    exit.reported = true;
    // 退出异常可能携带地址或参数，只输出固定分类。
    console.error({ render_id, reason: "容器异常退出" });
  });
}

export async function submit(ctx: RenderContext, env: Env, request: Request, start: number, state: Admission): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/run") {
    return new Response(null, { status: 404 });
  }
  const { container, storage } = ctx;
  let end = start + decisionMs;
  if (Date.now() >= end) return unavailable();
  // 绑定传入的请求头可能只读。保留原始字节，内部头只由宿主写入。
  const body = await request.arrayBuffer();
  const value = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
  const headers = new Headers(request.headers);
  headers.delete(dispatchHeader);
  let incoming: ReturnType<typeof receipt> | undefined;
  // 缺少回调地址的请求仍交给原端口返回具体校验错误，协议保证这类请求不能执行。
  if (value?.callback_url !== undefined) {
    let parsed;
    try {
      parsed = parseJob(value, localHttp);
    } catch (error) {
      return Response.json({ code: "bad_request", message: error instanceof Error ? error.message : "请求无效" },
        { status: 400 });
    }
    const { job_id, render_id, callback_url, callback_token, timeout_ms } = parsed;
    if (ctx.id.name !== render_id) return unavailable();
    incoming = receipt({ job_id, render_id, callback_url, callback_token }, start, timeout_ms);
  }
  state.uncertain = !!incoming;
  const saved = await storage.get<Receipt>("receipt");
  if (saved) {
    if (Date.now() < saved.forgetAt) {
      return incoming ? duplicate(ctx, saved, incoming) : new Response(null, { status: 409 });
    }
    // 即使清理闹钟滞后，也先收尾上一轮，不给旧凭据续期。
    await checkReceipt(ctx, env, saved, () => release(ctx, env, saved));
    return unavailable();
  }
  const legacy = await storage.get<Job>("job");
  const current = container.running ? legacy : undefined;
  if (legacy && incoming) {
    // 旧宿主在转发前就写 job。只有确认死亡或空闲且回收后，才能让调用方重试。
    if (container.running) {
      await schedule(ctx, legacy.killAt ?? legacy.deadline);
      const busy = await busyCount(container, Math.min(2_000, end - Date.now()));
      if (busy === undefined) return unknown();
      if (busy > 0) return new Response(null, { status: 409 });
    }
    await cleanup(ctx, env);
    return unavailable();
  }
  state.uncertain = false;
  if (current && Date.now() >= current.deadline) {
    await checkJob(ctx, env);
    return unavailable();
  }
  let slot = await storage.get<Slot>("slot");
  if (slot?.releasing) {
    await cleanup(ctx, env);
    return unavailable();
  }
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
    // 旧标识没有预热截止，按原格式归还，避免赋予代次后把一小时撤销期缩成 40 秒。
    if (slot && (slot.warmUntil ?? 0) <= Date.now()) {
      await cleanup(ctx, env);
      slot = undefined;
    }
    slot ??= { renderId, token: crypto.randomUUID(), warmUntil: Date.now() + startupMs };
    const warmUntil = slot.warmUntil!;
    end = Math.min(end, warmUntil);
    slot.generation = (slot.generation ?? 0) + 1;
    // 重派只能消费首次预热剩余的时间，申请回包丢失也能按原标识回收。
    await storage.setAlarm(warmUntil);
    await storage.delete("job");
    await storage.put("slot", slot);
    // 先覆盖整轮。新协议收单后无需再等协调者，旧路径仍按实际截止时间校准。
    const expiresAt = incoming
      ? warmUntil + addressMs + incoming.execution.timeoutMs + graceMs
      : warmUntil + forwardMs + jobTimeout(env) + graceMs;
    if (Date.now() >= end) return unavailable();
    if (!await bounded(end - Date.now(), () => updateSlot(env, slot!, expiresAt))) {
      // 对象可能在上次启动途中重建，不能让尚未收单的进程失去回收闹钟。
      if (!container.running) await cleanup(ctx, env);
      return new Response(null, { status: 429 });
    }
    if (Date.now() >= end) return unavailable();
    try {
      if (!container.running) {
        container.start({
          image: container.images.base,
          instance: instanceType(env),
          env: { RENDER_KEY: env.RENDER_KEY, PORT: "8080", MAX_JOBS: "1", ...(localHttp && { ALLOW_HTTP: "1" }) },
          enableInternet: true,
        });
        watch(ctx);
      }
    } catch {
      await cleanup(ctx, env);
      return unavailable();
    }
    if (!await ready(container, incoming ? end : warmUntil)) {
      // 保留启动前已安排的回收闹钟，下一次请求可以直接使用预热中的实例。
      if (Date.now() >= warmUntil) await cleanup(ctx, env);
      return unavailable();
    }
    if (Date.now() >= end) return unavailable();
    if (incoming) {
      const record = incoming;
      const by = Math.min(Date.now() + forwardMs, end);
      headers.set("x-render-attempt", record.execution.id);
      headers.set("x-render-generation", String(slot.generation));
      headers.set("x-render-until", String(record.history[0]!.expiresAt));
      // 暂存时容器时钟可能偏快。宿主仍按原期限拒绝迟到的响应，不为其签发启动指令。
      headers.set("x-render-by", String(by + startClockSkewMs));
      const response = await bounded(by - Date.now(), signal => container.getTcpPort(8080).fetch(origin + "/prepare",
        new Request(origin + "/prepare", { method: "POST", headers, body, signal, redirect: "manual" })));
      if (![202, 404, 409].includes(response.status) && Date.now() < by) return response;
      void response.body?.cancel().catch(() => {});
      if (response.status === 404) {
        state.uncertain = true;
        const busy = await busyCount(container, 2_000);
        if (busy === 0 || !container.running) {
          await cleanup(ctx, env);
          return unavailable();
        }
        // 不兼容镜像也可能仍在执行旧作业，交给旧版回收流程。
        const deadline = Date.now() + jobTimeout(env);
        await storage.put<Job>("job", { deadline });
        await schedule(ctx, deadline);
        return busy === undefined ? unknown() : new Response(null, { status: 409 });
      }
      if (Date.now() >= by || response.status !== 202) return unavailable();
      // 事务回调结束到持久提交确认之间仍可能超时，外层不能宣称未收单。
      state.uncertain = true;
      await storage.transaction(async txn => {
        await txn.put("receipt", record);
        await txn.setAlarm(Date.now());
        if (Date.now() >= end) {
          state.uncertain = false;
          throw new Error("受理超时");
        }
      });
      // 申请时的租期已覆盖整轮，执行由闹钟启动，不依赖请求连接，也无需等待校准。
      return Response.json({ accepted: true }, { status: 202 });
    }
    // 收单响应丢失时，按可能已收单处理，交给健康检查回收。
    const deadline = Date.now() + jobTimeout(env);
    await storage.put<Job>("job", { deadline });
    await schedule(ctx, deadline);
  }

  if (Date.now() >= end) return unavailable();
  const response = await bounded(Math.min(forwardMs, end - Date.now()), signal => container.getTcpPort(8080).fetch(
    origin + "/run", new Request(request.url, { method: "POST", headers, body, signal, redirect: "manual" }),
  ));
  // 只有新收单才重置时限。重复提交的 409 或参数错误均不延长已有作业，名额也收回到原作业的回收时间。
  const deadline = response.status === 202 ? Date.now() + jobTimeout(env) : current?.deadline;
  if (response.status === 202) {
    await storage.put<Job>("job", { deadline: deadline! });
    await schedule(ctx, deadline!);
  }
  if (!current && response.status >= 400) await storage.delete("job");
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
    // 对象重建时重新监听。若还在同一上下文，多个监听共享本次启动的退出状态。
    if (ctx.container.running) watch(ctx, exitWatches.get(ctx));
  }

  // DO 等待网络时可交错处理事件。串行化收单与回收，避免旧的空闲探测销毁刚收单的容器。
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  fetch(request: Request): Promise<Response> {
    const start = Number(request.headers.get(dispatchHeader) ?? Date.now());
    return respondBy(start + 39_000, state => this.enqueue(() => submit(this.ctx, this.env, request, start, state)));
  }

  alarm(): Promise<void> {
    return this.enqueue(() => checkJob(this.ctx, this.env));
  }
}
