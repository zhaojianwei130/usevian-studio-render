import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { RenderContainer } from "../../deploy/cloudflare/worker.ts";
import type { ContainerPort, Env, RenderContext } from "../../deploy/cloudflare/types.d.ts";

const key = "test-only";
const raw = '{ "render_id" : "R_1-a", "extra" : "保持原字节" }\n';

function request(body: BodyInit = raw, token = key) {
  return new Request("https://example.invalid/run", {
    method: "POST",
    headers: { "x-render-key": token, "content-type": "application/json", "x-extra": "trace" },
    body,
    duplex: "half",
  } as RequestInit);
}

function setup(timeout?: string) {
  const monitor = Promise.withResolvers<void>();
  const state = new Map<string, unknown>();
  let alarmAt: number | undefined;
  const health = vi.fn(async () => Response.json({ ok: true, busy: 1 }));
  const run = vi.fn(async (_request: Request) => Response.json({ accepted: true }, { status: 202 }));
  const port: ContainerPort = {
    fetch: vi.fn<ContainerPort["fetch"]>(async (url, init) => {
      if (url === "http://localhost:8080/healthz") return health();
      if (url === "http://localhost:8080/run" && init instanceof Request) return run(init);
      throw new Error("没有对应的假端口");
    }),
  };
  const container = {
    running: false,
    start: vi.fn(() => { container.running = true; }),
    monitor: vi.fn(() => monitor.promise),
    signal: vi.fn(),
    destroy: vi.fn(async () => { container.running = false; }),
    getTcpPort: vi.fn(() => port),
  };
  const ctx: RenderContext = {
    id: { name: "R_1-a" },
    container,
    storage: {
      async get<T>(name: string) { return state.get(name) as T | undefined; },
      async put(name, value) { state.set(name, value); },
      async delete(name) { return state.delete(name); },
      async setAlarm(ms) { alarmAt = ms; },
      async deleteAlarm() { alarmAt = undefined; },
    },
  };
  const objects = new Map<string, RenderContainer>();
  const namespace = {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn((id: { name?: string }): RenderContainer => {
      const name = id.name!;
      if (!objects.has(name)) objects.set(name, new RenderContainer(ctx, env));
      return objects.get(name)!;
    }),
  };
  const env: Env = { RENDER_KEY: key, JOB_TIMEOUT_MS: timeout, RENDER: namespace };
  const send = (req = request()) => worker.fetch(req, env);
  async function fireAlarm() {
    if (alarmAt === undefined) throw new Error("未设置闹钟");
    await vi.advanceTimersByTimeAsync(alarmAt - Date.now());
    alarmAt = undefined;
    // 模拟两次轮询之间对象被回收，不能依赖原实例的内存。
    const instance = new RenderContainer(ctx, env);
    objects.set(ctx.id.name!, instance);
    return instance.alarm();
  }
  return { send, env, objects, container, health, run, namespace, monitor, fireAlarm, alarm: () => alarmAt };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("入口只允许已鉴权且能定位作业的请求访问容器", () => {
  it("健康检查、错误路径和错误方法都不访问对象", async () => {
    const { send, namespace } = setup();
    const health = await send(new Request("https://example.invalid/healthz"));
    expect(await health.json()).toEqual({ ok: true });
    for (const path of ["/missing", "/run"]) {
      expect((await send(new Request("https://example.invalid" + path))).status).toBe(404);
    }
    expect(namespace.idFromName).not.toHaveBeenCalled();
  });

  it("先验密钥再读正文，空配置也拒绝访问", async () => {
    const { send, env, namespace, container } = setup();
    for (const token of ["", "test-onlY", "short"]) {
      const req = request("无效", token);
      if (!token) req.headers.delete("x-render-key");
      expect((await send(req)).status).toBe(401);
      expect(req.bodyUsed).toBe(false);
    }
    env.RENDER_KEY = " ";
    expect((await send()).status).toBe(401);
    expect(namespace.get).not.toHaveBeenCalled();
    expect(container.start).not.toHaveBeenCalled();
  });

  it("拒绝超过 1 MiB 的声明长度和实际分块，恰好等于上限可转发", async () => {
    const { send, namespace } = setup();
    const declared = request();
    declared.headers.set("content-length", "1048577");
    expect((await send(declared)).status).toBe(413);
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    expect((await send(request(stream))).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(namespace.get).not.toHaveBeenCalled();
    const body = '{"render_id":"x"}'.padEnd(1024 * 1024);
    expect((await send(request(body))).status).toBe(202);
  });

  it("无效 JSON、缺失、非字符串、越界或非法字符均拒绝", async () => {
    const { send, namespace } = setup();
    for (const body of ["{", "null", "{}", ...[1, "", "x/1", "中", "x".repeat(65)]
      .map(render_id => JSON.stringify({ render_id }))]) {
      expect((await send(request(body))).status).toBe(400);
    }
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it("并发同名请求只启动一次，原样透传字节、请求头、收单及冲突响应", async () => {
    const { send, objects, run, namespace, container } = setup();
    run.mockResolvedValueOnce(new Response("已接收", { status: 202 }))
      .mockResolvedValueOnce(new Response("冲突", { status: 409, headers: { "x-test": "id" } }));
    const [accepted, conflict] = await Promise.all([send(), send()]);
    expect(objects.size).toBe(1);
    expect(namespace.idFromName.mock.calls).toEqual([["R_1-a"], ["R_1-a"]]);
    expect(container.start).toHaveBeenCalledExactlyOnceWith({
      env: { RENDER_KEY: key, PORT: "8080", MAX_JOBS: "1" }, enableInternet: true,
    });
    expect(container.getTcpPort).toHaveBeenCalledWith(8080);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [req] of run.mock.calls) {
      expect(req.method).toBe("POST");
      expect([...req.headers]).toEqual([...request().headers]);
      expect(await req.text()).toBe(raw);
    }
    expect([accepted.status, await accepted.text()]).toEqual([202, "已接收"]);
    expect([conflict.status, await conflict.text(), conflict.headers.get("x-test")])
      .toEqual([409, "冲突", "id"]);
  });
});

describe("容器的启动与回收", () => {
  it("先退避重试，端口就绪才提交", async () => {
    const { send, health, run } = setup();
    health.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    const result = send();
    await vi.advanceTimersByTimeAsync(299);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(202);
    expect(health).toHaveBeenCalledTimes(3);
  });

  it("端口一直挂起也在 60 秒时销毁并返回 503", async () => {
    const { send, health, run, container, alarm } = setup();
    health.mockImplementation(() => new Promise(() => {}));
    const result = send();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(container.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(503);
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(alarm()).toBeUndefined();
  });

  it("忙时续期，探测失败不误杀，空闲停止轮询", async () => {
    const { send, fireAlarm, health, alarm, container } = setup();
    await send();
    expect(alarm()).toBe(30_000);
    await fireAlarm();
    expect(alarm()).toBe(60_000);
    health.mockRejectedValueOnce(new Error());
    await fireAlarm();
    expect(alarm()).toBe(90_000);
    expect(container.destroy).not.toHaveBeenCalled();
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(alarm()).toBeUndefined();
  });

  it("重复提交不推迟截止时间，跨对象重建保留 30 秒关停期", async () => {
    const { send, fireAlarm, run, alarm, container } = setup("35000");
    await send();
    await fireAlarm();
    run.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await send()).status).toBe(409);
    expect(alarm()).toBe(35_000);
    await fireAlarm();
    expect(container.signal).toHaveBeenCalledExactlyOnceWith(15);
    expect(container.destroy).not.toHaveBeenCalled();
    expect(alarm()).toBe(65_000);
    expect((await send()).status).toBe(503);
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(alarm()).toBeUndefined();
  });

  it("默认时限为 30 分钟", async () => {
    const { send, fireAlarm, container } = setup();
    await send();
    for (let i = 1; i < 60; i++) await fireAlarm();
    expect(container.signal).not.toHaveBeenCalled();
    await fireAlarm();
    expect(Date.now()).toBe(1_800_000);
    expect(container.signal).toHaveBeenCalledWith(15);
  });

  it("容器拒绝作业后仍回收空闲实例", async () => {
    const { send, run, health, fireAlarm, container } = setup();
    run.mockResolvedValueOnce(new Response("参数错误", { status: 400 }));
    expect((await send()).status).toBe(400);
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  it("异常退出日志仅记录作业标识与固定原因", async () => {
    const { send, monitor } = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await send();
    monitor.reject(new Error("https://example.invalid/?secret=xxx " + raw));
    await Promise.resolve();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: "R_1-a", reason: "容器异常退出" });
  });
});

describe("收单结果不确定时不重放请求", () => {
  it("端口迟迟不回包仍保留回收检查，DO 重建后恢复监听", async () => {
    const { run, send, container, alarm, fireAlarm, health } = setup();
    run.mockImplementationOnce(() => new Promise(() => {}));
    const result = send();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await result).status).toBe(503);
    expect(alarm()).toBe(30_000);
    await fireAlarm();
    expect(container.monitor).toHaveBeenCalledTimes(2);
    expect(container.destroy).not.toHaveBeenCalled();
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("进程自行退出后停止闹钟，后续新作业重新启动", async () => {
    const { send, container, fireAlarm, alarm } = setup();
    await send();
    container.running = false;
    await fireAlarm();
    expect(alarm()).toBeUndefined();
    expect(container.destroy).not.toHaveBeenCalled();
    expect((await send()).status).toBe(202);
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(alarm()).toBe(60_000);
  });
});
