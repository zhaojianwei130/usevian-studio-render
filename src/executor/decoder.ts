import type { playback } from "./layers.ts";
import { sourceTime } from "../manifest/timeline.ts";
import { colorFields, streamColor, type ColorTags } from "./color.ts";
import { probe } from "./local.ts";

type Playback = ReturnType<typeof playback>;

type Frames = {
  streams: (ColorTags & { time_base: string; start_pts?: number; pix_fmt: string })[];
  frames: { best_effort_timestamp: number }[];
};

// 每个图层只探测一次，三个分段共用同一份显示时间戳，兼容 B 帧和可变帧率。
export async function timestamps(path: string, layer: Playback, duration: number, signal: AbortSignal) {
  const end = Math.ceil(sourceTime(layer, duration)) + 1000;
  // 取帧时间相对视频流起点，探测区间也必须相对起点；写绝对终点时，起始时间戳不为零的素材会少读甚至读不到帧。
  const info: Frames = await probe(path, [
    "-select_streams", "v:0", "-read_intervals", `%+${end / 1000}`,
    "-show_entries", `stream=time_base,start_pts,pix_fmt,${colorFields}:frame=best_effort_timestamp`,
  ], signal);
  const stream = info.streams[0]!;
  const [num, den] = stream.time_base.split("/").map(Number);
  const start = stream.start_pts ?? 0;
  const times = info.frames.map(f => (f.best_effort_timestamp - start) * num! * 1000 / den!);
  if (!times.length || !times.every(Number.isFinite)) throw new Error("缺少视频帧时间戳");
  return { times, ...streamColor(stream), opaque: /^(?:yuvj?\d+p|nv12|rgb24|bgr24|gray)/.test(stream.pix_fmt) };
}

// 用平衡的条件表达式查整数表，避免长场景把滤镜表达式解析栈耗尽。
export function lookup(variable: string, values: number[], keys?: number[]) {
  function build(lo: number, hi: number): string {
    if (lo === hi) return String(values[lo]!);
    const mid = (lo + hi) >> 1;
    const a = build(lo, mid), b = build(mid + 1, hi);
    return a === b ? a : `if(lte(${variable},${keys?.[mid] ?? mid}),${a},${b})`;
  }
  return build(0, values.length - 1);
}

export function selectFrames(times: number[], layer: Playback, sceneMs: number[], fps: number) {
  let index = -1;
  const indices = sceneMs.map(ms => {
    const target = sourceTime(layer, ms);
    while (index + 1 < times.length && times[index + 1]! <= target + 1e-9) index++;
    if (index < 0) throw new Error("源时间没有可用帧");
    return index;
  });
  const first = indices[0]!;
  const last = indices.at(-1)!;
  const trim = `trim=start_frame=${first}:end_frame=${last + 1}`;
  if (indices.every((v, i) => v === first + i)) {
    // fps 明确输出帧率元数据，转场两路即便源帧率不同也能同步。
    return `${trim},tpad=stop=1:stop_mode=clone,settb=1/${fps},setpts=N,fps=${fps},trim=end_frame=${indices.length}`;
  }

  // 每个源帧标上它首次出现的目标帧号。被跳过的源帧同下一帧同号，
  // fps 会保留同号的最后一帧。末尾追加哨兵让定格精确延续到段尾。
  const keys: number[] = [], values: number[] = [];
  for (const [i, v] of indices.entries()) {
    if (v !== indices[i - 1]) {
      keys.push(v - first);
      values.push(i);
    }
  }
  values.push(indices.length);
  return [trim, "tpad=stop=1:stop_mode=clone", `settb=1/${fps}`,
    `setpts='${lookup("N", values, keys)}'`, `fps=${fps}`, `trim=end_frame=${indices.length}`].join(",");
}
