// 按 Cloudflare Containers 文档的 `ctx.container` 接口手写，部署前由总负责人核对。
// 仅声明宿主实际依赖的运行时能力，避免把 Worker 全局类型引入 Node 服务。
export interface ContainerPort {
  fetch(url: string | URL, init?: RequestInit | Request): Promise<Response>;
}

export type InstanceType = "lite" | "basic" | `standard-${1 | 2 | 3 | 4}`;

export interface Container {
  readonly running: boolean;
  readonly images: Readonly<Record<string, string> & { base: string }>;
  start(options: {
    image: string;
    instance?: InstanceType | { vcpu: number; memoryMib: number; diskMb: number };
    env?: Record<string, string>;
    enableInternet?: boolean;
    entrypoint?: string[];
  }): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  signal(signo: number): void;
  getTcpPort(port: number): ContainerPort;
}

interface ObjectId {
  readonly name?: string;
}

export interface RenderContext {
  readonly id: ObjectId;
  readonly container: Container;
  readonly storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    // 收单记录和唤醒执行的闹钟必须同时生效或同时回滚。
    transaction<T>(run: (txn: Pick<RenderContext["storage"], "put" | "setAlarm">) => Promise<T>): Promise<T>;
    setAlarm(ms: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

interface Namespace {
  idFromName(name: string): ObjectId;
  get(id: ObjectId): { fetch(request: Request): Promise<Response> };
}

type SlotTransaction = Pick<RenderContext["storage"], "get" | "put" | "delete" | "setAlarm"> & {
  getAlarm(): Promise<number | null>;
  list<T>(options: { prefix: string; limit: number }): Promise<Map<string, T>>;
};

export interface SlotsContext {
  readonly storage: {
    transaction<T>(run: (txn: SlotTransaction) => Promise<T>): Promise<T>;
  };
}

export interface Env {
  RENDER_KEY: string;
  JOB_TIMEOUT_MS?: string;
  INSTANCE_TYPE?: string;
  MAX_INSTANCES?: string;
  RENDER: Namespace;
  SLOTS: Namespace;
}
