import { describe, expect, it } from "vitest";
import { DEFAULT_VIDEO_FRAMING, parseVideoFraming } from "../video-framing.ts";

describe("构图参数契约", () => {
  it("兼容旧调用，拒绝非数值和滤镜注入", () => {
    expect(parseVideoFraming(undefined)).toEqual(DEFAULT_VIDEO_FRAMING);
    for (const value of [null, [], "crop", { mode: "crop;movie=/tmp/x" }, { mode: "crop", positionX: -1 }, { positionY: Infinity }, { positionX: "0.5" }, { positionY: null }]) {
      expect(() => parseVideoFraming(value)).toThrow("INVALID_VIDEO_FRAMING");
    }
    expect(parseVideoFraming({ mode: "fit", positionX: 1 })).toEqual({ mode: "fit", positionX: 0.5, positionY: 0.5 });
  });
});
