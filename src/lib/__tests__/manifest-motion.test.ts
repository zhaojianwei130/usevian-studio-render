// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { placement } from "../../manifest/geometry.ts";
import { round, sourceTime, timeline } from "../../manifest/timeline.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
const width = 320, height = 240;
const motion = {
  from: { scale: 1, cx: 0.5, cy: 0.5 },
  to: { scale: 1.3, cx: 0.4, cy: 0.56 },
  easing: "ease_in_out_cubic",
} as const;

const photoPoint = { x: 106, y: 82 };
const widePoint = { x: 216, y: 100 };
const clipPoint = (i: number) => ({ x: 54 + 8 * i, y: 144 });

async function marker(file: string, h: number, { x, y }: typeof photoPoint) {
  const square = await sharp({ create: { width: 16, height: 16, channels: 3, background: "white" } }).png().toBuffer();
  await sharp({ create: { width, height: h, channels: 3, background: "black" } })
    .composite([{ input: square, left: x - 8, top: y - 8 }]).removeAlpha().png().toFile(file);
}

// 相邻场景的标记分居画布两侧，转场期间也能独立测量双方。按各自淡化亮度的
// 一半剔除编码噪声，用像素中心坐标求质心，避免把左上角当成像素中心。
function centroid(frame: Buffer, right: boolean, opacity: number) {
  let x = 0, y = 0, count = 0;
  const left = right ? width / 2 : 0;
  for (let row = 0; row < height; row++) {
    for (let col = left; col < left + width / 2; col++) {
      if (frame[row * width + col]! < 127.5 * opacity) continue;
      x += col + 0.5;
      y += row + 0.5;
      count++;
    }
  }
  return { x: x / count, y: y / count };
}

it.each(["1", "4"])("并发 %s 时按规范逐帧核对静图、模糊填充和变速视频的运镜及淡化重叠", async limit => {
  const dir = await mkdtemp(join(tmpdir(), "运镜对帧-"));
  try {
    const photo = join(dir, "photo.png"), wide = join(dir, "wide.png"), clip = join(dir, "clip.mp4");
    await marker(photo, height, photoPoint);
    await marker(wide, 180, widePoint);
    // 10 fps 的每帧横坐标唯一，能分辨重复取帧、跳到错误源帧和片尾定格。
    for (let i = 0; i < 10; i++) await marker(join(dir, `src-${i}.png`), height, clipPoint(i));
    await run(ffmpegBin(), ["-v", "error", "-framerate", "10", "-i", join(dir, "src-%d.png"),
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "0", clip]);

    const m = fixture(width, height);
    m.canvas.background = "#000000";
    m.assets = {
      photo: { type: "image", width, height },
      wide: { type: "image", width, height: 180 },
      clip: { type: "video", width, height, duration_ms: 1000 },
    };
    // 两次进入都落在帧之间，第二场景的缓动加速段落在重叠内。
    m.scenes = [
      scene("photo", 1992, 0, { motion }),
      scene("wide", 550, 250, { fit: "blur_fill", motion }),
      scene("clip", 950, 250, { in_ms: 137, out_ms: 870, speed: 1.25, motion }),
    ];
    const manifestPath = join(dir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(m));
    vi.stubEnv("COMPOSE_CONCURRENCY", limit);
    const { video } = await composeExecutor.run({
      manifestPath, assetPaths: { photo, wide, clip }, outputDir: join(dir, "out"),
      signal: new AbortController().signal, onProgress() {},
    });
    const { fps } = m.canvas;
    const { frames, starts_ms } = timeline(m.scenes, fps);
    const size = width * height;
    const { stdout } = await run(ffmpegBin(), [
      "-v", "error", "-i", video, "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { encoding: "buffer", maxBuffer: size * frames });
    expect(stdout.length).toBe(size * frames);
    for (let k = 0; k < frames; k++) {
      const frame = stdout.subarray(k * size, (k + 1) * size);
      for (const [i, s] of m.scenes.entries()) {
        const ms = (k * 1000 - starts_ms[i]! * fps) / fps;
        if (ms < 0 || ms >= s.duration_ms) continue;
        const layer = s.layers[0]!;
        if (layer.kind !== "media") throw new Error("需要媒体图层");
        const asset = m.assets[layer.asset]!;
        if (asset.type !== "image" && asset.type !== "video") throw new Error("需要图片或视频");
        const box = placement(m.canvas, asset, layer.fit, layer.motion, ms / s.duration_ms);
        const point = asset.type === "video" ? clipPoint(Math.floor(sourceTime(layer, ms) / 100))
          : layer.asset === "wide" ? widePoint : photoPoint;
        const x = round(box.left) + round(box.width) * point.x / asset.width;
        const y = round(box.top) + round(box.height) * point.y / asset.height;
        const fadeIn = s.transition_in.duration_ms;
        const fadeOut = m.scenes[i + 1]?.transition_in.duration_ms;
        const opacity = Math.min(1, fadeIn ? ms / fadeIn : 1, fadeOut ? (s.duration_ms - ms) / fadeOut : 1);
        const actual = centroid(frame, layer.asset === "wide", opacity);
        const label = `${layer.asset} 第 ${k} 帧，期望 (${x}, ${y})，实测 (${actual.x}, ${actual.y})`;
        expect(Math.max(Math.abs(actual.x - x), Math.abs(actual.y - y)), label).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
