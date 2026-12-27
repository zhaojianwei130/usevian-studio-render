import { JobError } from "./protocol.ts";

export interface ComposeExecutor {
  run(input: {
    manifestPath: string;
    assetPaths: Record<string, string>;
    outputDir: string;
    signal: AbortSignal;
    needsCover?: boolean;
    onProgress(percent: number): void;
  }): Promise<{ video: string; cover: string | null }>;
}

let executor: ComposeExecutor = {
  async run() { throw new JobError("unsupported_feature"); },
};

export function registerComposeExecutor(implementation: ComposeExecutor) {
  const previous = executor;
  executor = implementation;
  return () => { executor = previous; };
}

export async function compose(input: Parameters<ComposeExecutor["run"]>[0]) {
  try {
    input.signal.throwIfAborted();
    return await executor.run(input);
  } catch (error) {
    // 并行开发的执行器只需约定 code，无须依赖本模块的异常类。
    if (error && typeof error === "object" && "code" in error
        && (error.code === "invalid_manifest" || error.code === "unsupported_feature"
          || error.code === "asset_too_large")) {
      throw new JobError(error.code);
    }
    throw new JobError("compose_failed");
  }
}
