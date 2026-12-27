// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";

// 取消后先发 SIGTERM 让 FFmpeg 收尾，超过宽限再强制结束。宿主的关停宽限按这个值预留。
export const killGraceMs = 3000;

interface Options {
  signal?: AbortSignal;
  maxBuffer?: number;
  /** 超过时限按取消处理，同样等进程真正退出后才返回。 */
  timeout?: number;
}

type Output<T> = { stdout: T; stderr: T };

function abortError(reason: unknown) {
  return Object.assign(new Error("媒体进程已取消", { cause: reason }), { name: "AbortError", code: "ABORT_ERR" });
}

export function runMedia(file: string, args: string[], options: Options & { encoding: "buffer" }): Promise<Output<Buffer>>;
export function runMedia(file: string, args: string[], options?: Options & { encoding?: "utf8" }): Promise<Output<string>>;
// promisify(execFile) 收到中止信号会立即拒绝，子进程却可能还在写作业目录。
// 这里保留子进程句柄，只在 close 之后才结束 Promise，上层清理目录、释放名额时进程一定已经退出。
export function runMedia(file: string, args: string[], options: Options & { encoding?: "buffer" | "utf8" } = {}) {
  const { signal, maxBuffer = 1024 * 1024, timeout, encoding = "utf8" } = options;
  return new Promise<Output<Buffer | string>>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    let stopped: Error | undefined;
    let force: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;
    const child = execFile(file, args, { maxBuffer, encoding: encoding === "buffer" ? "buffer" : "utf8" },
      (error, stdout, stderr) => {
        clearTimeout(force);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (stopped) return reject(stopped);
        if (error) return reject(Object.assign(error, { stdout, stderr }));
        resolve({ stdout, stderr });
      });
    function stop(reason: Error) {
      if (stopped) return;
      stopped = reason;
      child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
    }
    function onAbort() { stop(abortError(signal!.reason)); }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeout !== undefined) {
      timer = setTimeout(() => stop(Object.assign(new Error("媒体进程超时"), { code: "ETIMEDOUT" })), timeout);
    }
  });
}
