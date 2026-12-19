import type { Manifest, Media, Scene } from "../../manifest/schema.ts";

export const full = { x: 0, y: 0, w: 1, h: 1 };

export function scene(asset: string, duration_ms: number, fade = 0, overrides: Partial<Media> = {}): Scene {
  return {
    id: asset, duration_ms,
    transition_in: { type: fade ? "fade" : "none", duration_ms: fade },
    layers: [{
      kind: "media", asset, rect: { ...full }, fit: "cover", speed: 1,
      volume_db: null, in_ms: 0, out_ms: 1000, motion: null, ...overrides,
    }],
    captions: [], overlays: [],
  };
}

export function fixture(width = 1080, height = 1920): Manifest {
  const size = { width: 320, height: 180 };
  return {
    version: 1, id: "test", canvas: { width, height, fps: 30, background: "#008000" },
    assets: {
      red: { type: "image", ...size },
      blue: { type: "video", ...size, duration_ms: 1000 },
      silent: { type: "video", ...size, duration_ms: 1000 },
      tone: { type: "audio", duration_ms: 400 },
      mark: { type: "svg", width: 100, height: 100 },
    },
    scenes: [scene("red", 1000), scene("blue", 1000, 400)],
    audio: { voice: [], music: [], sfx: [] },
    aigc: { visible: null, metadata: null },
    output: { loudness_lufs: -16, audio_sample_rate: 48000, video: { codec: "h264", crf: 18 } },
    extras: { cover_at_ms: null, srt: true, jianying: true },
  };
}
