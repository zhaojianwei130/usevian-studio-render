// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { linuxTree, memoryPeaks, psTree } from "../../cli/bench-memory.ts";

it("按父子关系找全后代，树峰值时的进程数与 FFmpeg 合计峰值独立记录", () => {
  const root = process.pid;
  const peaks = memoryPeaks("/opt/编 码/ffmpeg");
  const base = `
    ${root + 3} ${root + 1} 200 /opt/编 码/ffmpeg
    ${root + 1} ${root} 50 helper
    ${root + 8} 1 5000 ffmpeg
    ${root + 7} ${root} 1000 ps
    ${root} 1 100 node
  `;
  peaks.record(psTree(base + `${root + 2} ${root} 120 ffmpeg\n${root + 4} ${root} 10 ffprobe`, root, root + 7));
  peaks.record(psTree(base + `${root + 4} ${root} 300 ffprobe`, root, root + 7));
  expect(peaks.result()).toEqual({ treeMaxRssKiB: 650, treeMaxProcs: 4, ffmpegMaxRssKiB: 320 });
});

it("采样不可用或没有捕获 FFmpeg 时不报告零值", () => {
  const peaks = memoryPeaks("ffmpeg");
  expect(() => psTree("", 1)).toThrow("基准进程");
  expect(peaks.result()).toEqual({ treeMaxRssKiB: "未测", treeMaxProcs: "未测", ffmpegMaxRssKiB: "未测" });
  peaks.record(psTree("1 0 100 node", 1));
  expect(peaks.result().ffmpegMaxRssKiB).toBe("未测");
});

it("遍历各线程 children，忽略已退出的子进程，不重复计算线程的 RSS", async () => {
  const proc = await mkdtemp(join(tmpdir(), "bench-proc-"));
  try {
    async function entry(pid: number, name: string, children: string) {
      const dir = join(proc, String(pid));
      await mkdir(join(dir, "task", String(pid)), { recursive: true });
      await writeFile(join(dir, "status"), `Name:\t${name}\nVmRSS:\t  ${pid} kB\n`);
      await writeFile(join(dir, "task", String(pid), "children"), children);
    }
    await entry(10, "node", "20 21 ");
    await entry(20, "helper", "30 ");
    await entry(30, "ffmpeg", "");
    await entry(40, "ffmpeg", "");
    await mkdir(join(proc, "10/task/11"));
    await writeFile(join(proc, "10/task/11/children"), "40 20 ");
    const snapshot = await linuxTree(10, proc);
    expect(snapshot.size).toBe(4);
    expect(snapshot.get(30)).toEqual({ name: "ffmpeg", rss: 30 });
    expect(snapshot.get(40)).toEqual({ name: "ffmpeg", rss: 40 });
    await rm(join(proc, "10/task/10/children"));
    await expect(linuxTree(10, proc)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});
