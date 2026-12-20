// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
type Entry = { rss: number; name: string };
type Snapshot = Map<number, Entry>;

// ps 自己也是 Node 的子进程，不能把采样开销计入合成。
export function psTree(output: string, root: number, sampler?: number): Snapshot {
  const children = new Map<number, number[]>();
  const rows: Snapshot = new Map();
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]), parent = Number(match[2]);
    if (pid === sampler) continue;
    rows.set(pid, { rss: Number(match[3]), name: basename(match[4]!.trim()) });
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(pid);
  }
  if (!rows.has(root)) throw new Error("ps 未返回基准进程");
  const tree: Snapshot = new Map();
  const queue = [root];
  for (const pid of queue) {
    if (tree.has(pid)) continue;
    tree.set(pid, rows.get(pid)!);
    queue.push(...children.get(pid) ?? []);
  }
  return tree;
}

async function macTree() {
  const result = run("ps", ["-A", "-ww", "-o", "pid=,ppid=,rss=,comm="], {
    maxBuffer: 8 * 1024 * 1024, timeout: 2000,
  });
  return psTree((await result).stdout, process.pid, result.child.pid);
}

function exited(error: unknown) {
  return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
}

// children 按创建子进程的线程分列，RSS 则按进程只算一次。
export async function linuxTree(root: number, proc = "/proc", skipped = new Set<number>()): Promise<Snapshot> {
  const tree: Snapshot = new Map();
  const pending = new Set([root]);
  for (const pid of pending) {
    const dir = `${proc}/${pid}`;
    try {
      const status = await readFile(dir + "/status", "utf8");
      const rss = status.match(/^VmRSS:[ \t]+(\d+) kB/m);
      const name = status.match(/^Name:[ \t]+(\S.*)$/m);
      // 内核可能在状态变成 Z 之前释放地址空间，不能依赖 State 判断退出。
      if (!rss || !name) {
        if (pid === root) throw new Error("无法读取进程 RSS 或名称");
        skipped.add(pid);
        continue;
      }
      tree.set(pid, { rss: Number(rss[1]), name: name[1]! });
      const threads = await readdir(dir + "/task");
      await Promise.all(threads.map(async tid => {
        try {
          const ids = await readFile(`${dir}/task/${tid}/children`, "utf8");
          for (const child of ids.match(/\d+/g) ?? []) pending.add(Number(child));
        } catch (error) {
          // 主线程的 children 缺失可能是内核不支持，不能把不完整的树当成有效采样。
          if (!exited(error) || Number(tid) === pid) throw error;
        }
      }));
    } catch (error) {
      if (!exited(error) || pid === root) throw error;
      tree.delete(pid);
      skipped.add(pid);
    }
  }
  return tree;
}

export function memoryPeaks(binary: string) {
  let treeMaxRssKiB = 0, treeMaxProcs = 0, ffmpegMaxRssKiB = 0;
  const name = basename(binary);
  return {
    record(tree: Snapshot) {
      let total = 0, ffmpeg = 0;
      for (const [pid, entry] of tree) {
        total += entry.rss;
        if (pid !== process.pid && (entry.name === "ffmpeg" || entry.name === name ||
            (process.platform === "linux" && entry.name === name.slice(0, 15)))) ffmpeg += entry.rss;
      }
      if (total > treeMaxRssKiB) {
        treeMaxRssKiB = total;
        treeMaxProcs = tree.size;
      }
      ffmpegMaxRssKiB = Math.max(ffmpegMaxRssKiB, ffmpeg);
    },
    result() {
      return {
        treeMaxRssKiB: treeMaxRssKiB || "未测",
        treeMaxProcs: treeMaxProcs || "未测",
        ffmpegMaxRssKiB: ffmpegMaxRssKiB || "未测",
      } as const;
    },
  };
}

function readTree(skipped: Set<number>) {
  if (process.platform === "linux") return linuxTree(process.pid, "/proc", skipped);
  if (process.platform === "darwin") return macTree();
  throw new Error("当前平台不支持进程树采样");
}

export function sampleMemory(binary: string, warnings: string[], read = readTree) {
  const peaks = memoryPeaks(binary);
  // 同一进程可能在连续多次采样时仍未被回收，每轮只按 PID 计一次。
  const skipped = new Set<number>();
  let active: Promise<void> | undefined;
  const timer = setInterval(tick, 100);
  function tick() {
    if (active) return;
    active = (async () => {
      try {
        peaks.record(await read(skipped));
      } catch (error) {
        clearInterval(timer);
        warnings.push(`内存采样停止：${(error as Error).message}`);
      } finally {
        active = undefined;
      }
    })();
  }
  tick();
  return async () => {
    clearInterval(timer);
    await active;
    if (skipped.size) warnings.push(`内存采样跳过 ${skipped.size} 个退出中的子进程`);
    return peaks.result();
  };
}
