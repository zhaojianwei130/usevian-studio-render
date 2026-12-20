// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { linuxTree, sampleMemory } from "../../cli/bench-memory.ts";

it("子进程未变成僵尸也可能丢失 RSS，按进程汇总告警且继续采样", async () => {
  const proc = await mkdtemp(join(tmpdir(), "bench-exit-"));
  try {
    async function entry(pid: number, status: string, children = "") {
      const dir = join(proc, String(pid));
      await mkdir(join(dir, "task", String(pid)), { recursive: true });
      await writeFile(join(dir, "status"), status);
      await writeFile(join(dir, "task", String(pid), "children"), children);
    }
    await entry(10, "Name:\tnode\nVmRSS:\t100 kB\n", "20 21 22 23");
    await entry(20, "Name:\tffmpeg\nState:\tS (sleeping)\n");
    await entry(21, "State:\tR\nVmRSS:\t42 kB\n");
    await entry(22, "Name:\tffmpeg\nVmRSS:\t200 kB\n");
    // 23 的整个目录已经消失。
    const tree = await linuxTree(10, proc);
    expect([...tree.keys()]).toEqual([10, 22]);
    const warnings: string[] = [];
    vi.useFakeTimers();
    const read = vi.fn((skipped: Set<number>) => linuxTree(10, proc, skipped));
    const stop = sampleMemory("ffmpeg", warnings, read);
    let peaks;
    try {
      // 等待首次读取结束后再推进定时器，第二次采样应更新峰值。
      await read.mock.results[0]!.value;
      expect(warnings).toEqual([]);
      await entry(22, "Name:\tffmpeg\nVmRSS:\t300 kB\n");
      vi.advanceTimersByTime(100);
    } finally {
      peaks = await stop();
    }
    expect(peaks).toEqual({ treeMaxRssKiB: 400, treeMaxProcs: 2, ffmpegMaxRssKiB: 300 });
    expect(warnings).toEqual(["内存采样跳过 3 个退出中的子进程"]);
  } finally {
    vi.useRealTimers();
    await rm(proc, { recursive: true, force: true });
  }
});

it.each(["Name:\tnode\nState:\tZ\n", "VmRSS:\t100 kB\n", "Name:\t\nVmRSS:\t100 kB\n"])(
  "根进程缺少 RSS 或名称时仍报错，避免把不完整的树当作峰值（%#）", async status => {
    const proc = await mkdtemp(join(tmpdir(), "bench-root-"));
    try {
      await mkdir(join(proc, "10"));
      await writeFile(join(proc, "10/status"), status);
      await expect(linuxTree(10, proc)).rejects.toThrow("无法读取进程 RSS 或名称");
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  },
);
