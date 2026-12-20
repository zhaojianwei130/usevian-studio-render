import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);

it("非整帧转场和定格在并发 1 与 4 下逐帧一致，拼接不丢帧或漂移", async () => {
  const dir = await mkdtemp(join(tmpdir(), "并行合成 & "));
  try {
    const red = join(dir, "red.png");
    const silent = join(dir, "silent.mp4");
    const mark = join(dir, "mark.svg");
    await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180", "-frames:v", "1", red]);
    await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1", "-c:v", "libx264", silent]);
    await writeFile(mark, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="50" fill="white"/></svg>');
    const m = fixture(360, 640);
    // 第二场景只有一帧独占画面，第三场景两端转场相接，没有独占帧。
    m.scenes = [
      scene("red", 517, 0, { motion: {
        from: { scale: 1, cx: 0.5, cy: 0.5 }, to: { scale: 1.2, cx: 0.7, cy: 0.6 }, easing: "ease_in_cubic",
      } }),
      scene("silent", 233, 100, { fit: "blur_fill" }),
      scene("red", 200, 100),
      scene("silent", 515, 100, { in_ms: 67, out_ms: 520, speed: 1.5 }),
    ];
    const graphic = { svg: "mark", rect: { x: 0.25, y: 0.5, w: 0.4, h: 0.3 }, start_ms: 28, end_ms: 490 };
    m.scenes[0]!.captions.push(graphic);
    m.scenes[3]!.overlays.push({ ...graphic, enter: "pop" });
    m.aigc.visible = { ...graphic, end_ms: 990, rect: { x: 0, y: 0, w: 0.1, h: 0.1 } };
    const manifestPath = join(dir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(m));
    async function render(limit: string) {
      vi.stubEnv("COMPOSE_CONCURRENCY", limit);
      const { video } = await composeExecutor.run({
        manifestPath, assetPaths: { red, silent, mark }, outputDir: join(dir, limit),
        signal: new AbortController().signal, onProgress() {},
      });
      const { stdout } = await run(ffprobeBin(), [
        "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time:stream=duration", "-of", "json", video,
      ]);
      const result = JSON.parse(stdout);
      expect(result.frames).toHaveLength(35);
      expect(Number(result.streams[0].duration)).toBeCloseTo(35 / 30, 6);
      for (const [i, frame] of result.frames.entries()) {
        expect(Number(frame.pts_time)).toBeCloseTo(i / 30, 6);
      }
      return video;
    }
    const a = await render("1");
    const b = await render("4");
    const { stdout } = await run(ffmpegBin(), [
      "-v", "error", "-i", a, "-i", b, "-lavfi", "psnr=stats_file=-", "-an", "-f", "null", "-",
    ]);
    const scores = [...stdout.matchAll(/psnr_avg:(inf|[\d.]+)/g)].map(v => v[1] === "inf" ? Infinity : Number(v[1]));
    expect(scores).toHaveLength(35);
    expect(Math.min(...scores)).toBeGreaterThanOrEqual(45);
    console.log("逐帧 PSNR 最小值", Math.min(...scores), "dB");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("以全局帧时间计算非整帧淡化，低帧率视频按显示时间戳重复取帧", async () => {
  const dir = await mkdtemp(join(tmpdir(), "淡化取帧-"));
  try {
    const red = join(dir, "red.png"), silent = join(dir, "silent.mp4");
    await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180", "-frames:v", "1", red]);
    await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i",
      "color=blue:s=320x180:r=10:d=1,drawbox=color=white:t=fill:enable='eq(n,2)'", "-c:v", "libx264",
      // 规范 1.1 §4.3：素材按 BT.601 编码，补标签使缺标签按 BT.709 的规则不改变它的含义。
      "-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-color_range", "tv", silent]);
    const m = fixture(320, 180);
    m.scenes = [scene("red", 315), scene("silent", 500, 100)];
    const manifestPath = join(dir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(m));
    const { video } = await composeExecutor.run({
      manifestPath, assetPaths: { red, silent }, outputDir: join(dir, "out"),
      signal: new AbortController().signal, onProgress() {},
    });
    const { stdout } = await run(ffmpegBin(), [
      "-v", "error", "-i", video, "-vf", "crop=2:2:160:90", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ], { encoding: "buffer" });
    expect(stdout.length).toBe(22 * 12);
    // 第 7 帧是 233⅓ 毫秒，转场已过 18⅓%。源第 2 帧对应全局 [415,515)。
    for (const [k, rgb] of [
      [6, [255, 0, 0]], [7, [208, 0, 47]], [8, [123, 0, 132]], [9, [38, 0, 217]],
      [12, [0, 0, 255]], [13, [255, 255, 255]], [15, [255, 255, 255]], [16, [0, 0, 255]],
    ] as const) {
      rgb.forEach((v, i) => expect(Math.abs(stdout[12 * k + i]! - v)).toBeLessThanOrEqual(8));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
