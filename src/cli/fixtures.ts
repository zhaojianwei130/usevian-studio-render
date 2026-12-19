import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { ffmpegBin } from "../lib/ffmpeg-path.ts";
import type { ComposeConfig } from "../lib/video-composer/composer.ts";

const run = promisify(execFile);

// 基准与端到端测试使用同样的三类镜头，并特意混用输入采样率。
export async function makeConfig(dir: string, shotMs: number, repeats = 1): Promise<ComposeConfig> {
  const duration = shotMs / 1000;
  const image = join(dir, "still.png");
  const sound = join(dir, "sound.mp4");
  const silent = join(dir, "silent.mp4");
  const voice = join(dir, "voice.wav");
  const music = join(dir, "music.wav");
  const generate = (...args: string[]) => run(ffmpegBin(), ["-v", "error", "-nostdin", "-f", "lavfi", "-i", ...args], { timeout: 120_000 });
  const video = "testsrc2=size=540x960:rate=30:duration=" + duration;
  const encode = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
  await generate(video, "-frames:v", "1", image);
  await generate(video, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=" + duration,
    ...encode, "-c:a", "aac", sound);
  await generate(video, "-an", ...encode, silent);
  await generate("sine=frequency=660:sample_rate=32000:duration=" + duration, voice);
  await generate("sine=frequency=220:sample_rate=96000:duration=" + duration * 3 * repeats, music);

  const transition = "direct_concat";
  const shots: ComposeConfig["clips"] = [
    { type: "image", filePath: image, motion: "zoom_in_slow", audioPath: voice, duration, transition },
    { type: "video", filePath: sound, hasAudio: true, duration, transition },
    { type: "video", filePath: silent, duration, transition },
  ];
  return {
    projectId: "local-render",
    clips: Array.from({ length: repeats }, () => shots).flat(),
    output: { resolution: "1080p", aspectRatio: "9:16", bgmPath: music },
  };
}
