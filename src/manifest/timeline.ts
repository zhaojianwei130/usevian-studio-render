import { invalid } from "./errors.ts";

type Timing = {
  duration_ms: number;
  transition_in: { type: string; duration_ms: number };
};

export const round = (n: number) => Math.floor(n + 0.5 + 1e-9);
export const firstFrame = (ms: number, fps: number) => Math.ceil(ms * fps / 1000);

export function timeline(scenes: Timing[], fps: number, maxMs = 180_000) {
  if (!scenes.length) invalid("scenes", "no_scene");
  const starts_ms: number[] = [];
  let total_ms = 0;
  for (const [i, scene] of scenes.entries()) {
    const path = `scenes[${i}]`;
    const { type, duration_ms: overlap } = scene.transition_in;
    const duration = scene.duration_ms;
    if (duration < 200) invalid(path + ".duration_ms", "scene_too_short");
    if (!i && type !== "none") invalid(path + ".transition_in.type", "first_scene_transition");
    if (type === "none" ? overlap !== 0 : overlap < 100) {
      invalid(path + ".transition_in.duration_ms", "invalid_transition");
    }
    if (i && 2 * overlap > Math.min(scenes[i - 1]!.duration_ms, duration)) {
      invalid(path + ".transition_in.duration_ms", "transition_too_long");
    }
    starts_ms.push(total_ms - overlap);
    total_ms = total_ms - overlap + duration;
  }
  if (total_ms > maxMs) invalid("scenes", "too_long");
  const frames = firstFrame(total_ms, fps);
  return { starts_ms, total_ms, frames, audio_samples: frames * 48000 / fps };
}

// 帧区间两端都取上整，避免对帧时间取整造成一帧偏移。
export function visibleFrames(a: number, b: number, fps: number) {
  const first = firstFrame(a, fps);
  const end = firstFrame(b, fps);
  return first < end ? [first, end - 1] as const : null;
}

export function span(duration: number, start: number, end: number, path = "span") {
  if (start < 0 || end < 0) invalid(path, "negative_time");
  if (end <= start) invalid(path, "empty_span");
  if (start >= duration) return { dropped: true, warnings: ["span_out_of_scene"] };
  return {
    span: [start, Math.min(end, duration)] as const,
    warnings: end > duration ? ["span_truncated"] : [],
  };
}

type Trim = { in_ms: number; out_ms: number; speed: number };
export function shown(t: Trim) {
  return round((t.out_ms - t.in_ms) / t.speed);
}

export function sourceTime(t: Trim, sceneMs: number) {
  return Math.min(t.out_ms - 1, t.in_ms + Math.min(sceneMs, shown(t)) * t.speed);
}

export function transitionProgress(frame: number, fps: number, start: number, overlap: number) {
  const elapsed = frame * 1000 - start * fps;
  return elapsed >= 0 && elapsed < overlap * fps ? elapsed / (overlap * fps) : null;
}
