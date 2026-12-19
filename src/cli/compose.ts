import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { probeMedia } from "../lib/media-probe.ts";
import { composeVideo, type ComposeConfig } from "../lib/video-composer/composer.ts";

export async function report(path: string, elapsedMs: number) {
  const info = await probeMedia(path, { requireFrameRate: true });
  if (!info.width || !info.height || !info.duration) throw new Error("无法读取成片参数");
  return {
    elapsedMs,
    sizeBytes: (await stat(path)).size,
    width: info.width,
    height: info.height,
    fps: info.frameRate,
    durationMs: Math.round(info.duration * 1000),
    sampleRateHz: info.sampleRate ?? null,
  };
}

async function main() {
  const [file, target] = process.argv.slice(2);
  if (!file || !target || process.argv.length !== 4) {
    throw new Error("用法 node dist/cli/compose.js <config.json> <output.mp4>");
  }
  const config: ComposeConfig = JSON.parse(await readFile(file, "utf8"));
  const start = performance.now();
  const path = await composeVideo(config, resolve(target));
  console.log(JSON.stringify(await report(path, Math.round(performance.now() - start))));
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
