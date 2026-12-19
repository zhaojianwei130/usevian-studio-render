import { execFile } from "node:child_process";
import { once } from "node:events";
import type { Media } from "../manifest/schema.ts";
import { sourceTime } from "../manifest/timeline.ts";
import { ffmpeg, localInput, probe, quiet, type Render } from "./local.ts";

type Frames = {
  streams: { width: number; height: number; time_base: string; start_pts?: number }[];
  frames: { best_effort_timestamp: number }[];
};

// 按原视频的显示时间戳取帧，兼容可变帧率。每个活动场景只缓存最近一次取到的源帧。
export async function decoder(render: Render, layer: Media, duration: number) {
  const { signal, paths } = render;
  const path = paths[layer.asset]!;
  // 数据包可能按解码顺序而非显示顺序到达，为末尾 B 帧留出探测余量。
  const end = Math.ceil(sourceTime(layer, duration)) + 1000;
  const info: Frames = await probe(path, [
    "-select_streams", "v:0", "-read_intervals", `%${end / 1000}`,
    "-show_entries", "stream=width,height,time_base,start_pts:frame=best_effort_timestamp",
  ], signal);
  const stream = info.streams[0]!;
  const [num, den] = stream.time_base.split("/").map(Number);
  const start = stream.start_pts ?? 0;
  const times = info.frames.map(f => (f.best_effort_timestamp - start) * num! * 1000 / den!);
  if (!times.length || !times.every(Number.isFinite)) throw new Error("缺少视频帧时间戳");

  const first = times.findLastIndex(t => t <= layer.in_ms);
  if (first < 0) throw new Error("源时间没有可用帧");
  const raw = { width: stream.width, height: stream.height, channels: 4 as const };
  const frame = Buffer.allocUnsafe(raw.width * raw.height * 4);
  const child = execFile(ffmpeg(), [
    ...quiet, ...localInput, "-noautorotate", "-i", path, "-map", "0:v:0",
    "-vf", `trim=start_frame=${first}`, "-fps_mode", "passthrough", "-frames:v", String(times.length - first),
    "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
  ], { signal, encoding: "buffer" });
  const closed = once(child, "close").catch(() => []);
  // execFile 默认收集整个 stdout。立即改为按需拉取，避免长视频占满内存。
  const pipe = child.stdout!.pause();
  pipe.removeAllListeners("data");
  const chunks = pipe[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  let index = first - 1;
  return {
    async at(ms: number) {
      const target = sourceTime(layer, ms);
      while (index + 1 < times.length && times[index + 1]! <= target + 1e-9) {
        let offset = 0;
        while (offset < frame.length) {
          if (!rest.length) {
            const next = await chunks.next();
            if (next.done) throw new Error("视频提前结束");
            rest = next.value;
          }
          const n = rest.copy(frame, offset);
          offset += n;
          rest = rest.subarray(n);
        }
        index++;
      }
      return { frame, raw };
    },
    async close() {
      pipe.destroy();
      child.kill();
      await closed;
    },
  };
}
