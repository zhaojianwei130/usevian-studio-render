import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeConfig } from "../../cli/fixtures.ts";
import { probeMedia } from "../media-probe.ts";
import { buildComposeInvocation, composeVideo, type ComposeConfig } from "../video-composer/composer.ts";

describe("本地合成", () => {
  it("图片配音、原生音轨、静音视频与背景音乐输出到指定文件，音频固定为 48 kHz", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compose-"));
    try {
      const config = await makeConfig(dir, 1000);
      config.output.videoPreset = "veryfast";
      const output = join(dir, '成片 " $ &.mp4');
      const before = await readdir(dir);
      expect(await composeVideo(config, output)).toBe(output);
      const info = await probeMedia(output, { requireFrameRate: true });
      expect(info).toMatchObject({
        width: 1080, height: 1920, frameRate: 30, sampleRate: 48000, audioCodec: "aac",
      });
      const expectedMs = config.clips.reduce((sum, clip) => sum + Math.round(clip.duration * 1000), 0);
      expect(Math.abs(info.duration * 1000 - expectedMs)).toBeLessThanOrEqual(100);
      expect(await readdir(dir)).toHaveLength(before.length + 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const config: ComposeConfig = {
    projectId: "id",
    clips: [{ type: "image", filePath: "/tmp/frame.png", duration: 1, transition: "direct_concat" }],
    output: { resolution: "720p", aspectRatio: "9:16" },
  };

  it("元数据仅按显式服务方写入，与画面角标相互独立", () => {
    expect(buildComposeInvocation(config).outputArgs).not.toContain("-metadata");
    const enabled = buildComposeInvocation({ ...config, aigc: { serviceProvider: "测试方" } });
    expect(enabled.outputArgs.join(" ")).toContain("服务提供者=测试方");
    expect(enabled.filterComplex).not.toContain("drawtext");
    const badge = buildComposeInvocation({ ...config, aigc: false,
      overlays: [{ text: "标识", style: "badge", startTime: 0, endTime: 1 }] });
    expect(badge.outputArgs).not.toContain("-metadata");
    expect(badge.filterComplex).toContain("标识");
  });

  it("拒绝非本地素材和相对输出路径", async () => {
    await expect(composeVideo(config, "out.mp4")).rejects.toThrow("绝对路径");
    await expect(composeVideo({ ...config, output: { ...config.output, bgmPath: "https://invalid.example/music" } },
      "/tmp/out.mp4")).rejects.toThrow("绝对路径");
  });
});
