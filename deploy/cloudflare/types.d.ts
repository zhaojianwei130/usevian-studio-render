// 按 Cloudflare Containers 文档的 `ctx.container` 接口手写，部署前由总负责人核对。
// 仅声明宿主实际依赖的运行时能力，避免把 Worker 全局类型引入 Node 服务。
export interface ContainerPort {
  fetch(url: string | URL, init?: RequestInit | Request): Promise<Response>;
}

export interface Container {
  readonly running: boolean;
  start(options?: {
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
    setAlarm(ms: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

export interface Env {
  RENDER_KEY: string;
  JOB_TIMEOUT_MS?: string;
  RENDER: {
    idFromName(name: string): ObjectId;
    get(id: ObjectId): { fetch(request: Request): Promise<Response> };
  };
}
