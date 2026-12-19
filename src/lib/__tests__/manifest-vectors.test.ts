import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type vectorsType from "../../../spec/timeline-vectors.json";
import { ease, pixels, placement } from "../../manifest/geometry.ts";
import { shown, sourceTime, span, timeline, transitionProgress, visibleFrames } from "../../manifest/timeline.ts";

const vectors: typeof vectorsType = JSON.parse(readFileSync("spec/timeline-vectors.json", "utf8"));

for (const v of vectors.timeline) {
  it(v.name, () => {
    const compute = () => timeline(v.scenes, v.fps, v.max_ms);
    if (v.expect.error) {
      const at = v.expect.at;
      expect(compute).toThrow(expect.objectContaining({
        reason: v.expect.error,
        path: at == null ? "scenes" : expect.stringContaining(`scenes[${at}]`),
      }));
    } else expect(compute()).toEqual(v.expect);
  });
}

it("按全局帧序号判断左闭右开的区间", () => {
  for (const v of vectors.visibility) expect(visibleFrames(v.a_ms, v.b_ms, v.fps)).toEqual(v.expect.frames);
});

it("字幕越界时区分截断、丢弃和错误", () => {
  for (const v of vectors.spans) {
    const compute = () => span(v.scene_ms, v.start_ms, v.end_ms);
    if (v.expect.error) expect(compute).toThrow(v.expect.error);
    else expect(compute()).toEqual(v.expect);
  }
});

it("变速剪裁后停在最后一帧", () => {
  for (const v of vectors.trim) {
    expect(shown(v)).toBe(v.expect.shown_ms);
    expect(v.samples.map(s => [s, sourceTime(v, s)])).toEqual(v.expect.src_ms);
  }
});

it("矩形按边取整，避免接缝", () => {
  for (const v of vectors.rect) expect(pixels(v.canvas, v.rect)).toEqual(v.expect);
});

it("四种缓动与规范一致", () => {
  for (const v of vectors.easing) for (const [t, y] of v.values) {
    expect(Math.abs(ease(v.easing, t!) - y!)).toBeLessThanOrEqual(1e-9);
  }
});

for (const v of vectors.motion) {
  it(v.name, () => {
    const size = (a: number[]) => ({ width: a[0]!, height: a[1]! });
    for (const [i, s] of v.samples.entries()) {
      const actual = placement(size(v.rect_px), size(v.source), v.fit, v.motion, s / v.scene_ms);
      const expected = v.expect[i]!;
      expect(s).toBe(expected.s_ms);
      expect(Math.abs(actual.scale - expected.scale)).toBeLessThanOrEqual(1e-6);
      for (const k of ["left", "top", "width", "height"] as const) {
        expect(Math.abs(actual[k] - expected[k])).toBeLessThanOrEqual(0.5);
      }
    }
  });
}

it("转场进度以重叠区间的准确起点计算", () => {
  for (const v of vectors.transition) {
    const { starts_ms } = timeline(v.scenes, v.fps);
    for (const { frame, scene, p } of v.expect) {
      const progress = v.scenes.map((s, i) => transitionProgress(frame, v.fps, starts_ms[i]!, s.transition_in.duration_ms));
      const active = progress.findIndex(x => x !== null);
      expect(active < 0 ? null : active).toBe(scene);
      if (p !== null) expect(Math.abs(progress[active]! - p)).toBeLessThanOrEqual(1e-6);
      else expect(progress.every(x => x === null)).toBe(true);
    }
  }
});
