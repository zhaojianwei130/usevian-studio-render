export interface ComposeExecutor {
  run(input: {
    manifestPath: string;            // 已下载的清单
    assetPaths: Record<string, string>;
    outputDir: string;               // 工作目录下的 out/
    signal: AbortSignal;             // 超时或服务关闭时中止
    onTiming?(stage: "decode" | "compose" | "encode" | "mix" | "cover", ms: number): void;
    onBenchmark?(stage: "decode" | "encode", us: bigint | null): void;
    onProgress(percent: number): void;
  }): Promise<{ video: string; cover: string | null }>;   // 产物的本地路径
}

export type Job = Parameters<ComposeExecutor["run"]>[0];
