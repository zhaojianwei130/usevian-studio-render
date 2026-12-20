import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { shown } from "../manifest/timeline.ts";
import { playback } from "./layers.ts";
import { ffmpeg, localInput, probe, quiet, type Render } from "./local.ts";

const run = promisify(execFile);
const gain = (db: number) => 10 ** (db / 20);

// 统一成双声道浮点 PCM 后按采样混合。变速用重解释采样率，保留音高变化。
async function decode(path: string, signal: AbortSignal, count: number, start = 0, speed = 1) {
  const filters = [
    "aresample=48000", `atrim=start_sample=${start}:end_sample=${start + Math.ceil(count * speed)}`,
    `asetrate=${Math.round(48000 * speed)}`, "aresample=48000", `atrim=end_sample=${count}`,
  ];
  const { stdout } = await run(ffmpeg(), [
    ...quiet, ...localInput, "-i", path, "-map", "0:a:0", "-af", filters.join(","),
    "-ac", "2", "-f", "f32le", "pipe:1",
  ], { signal, encoding: "buffer", maxBuffer: count * 8 + 8192 });
  return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
}

export function duckEnvelope(count: number, ranges: [number, number][]) {
  const envelope = new Float32Array(count);
  const ramp = 150 * 48;
  // 相邻配音的斜坡取较深者，重叠部分只压低一次。
  for (const [a, b] of ranges) {
    if (b <= a) continue;
    for (let i = Math.max(0, a - ramp); i < Math.min(count, b + ramp); i++) {
      envelope[i] = Math.max(envelope[i]!, Math.min(1, 1 + (i - a) / ramp, 1 + (b - i) / ramp));
    }
  }
  return envelope;
}

export async function mixAudio({ manifest: m, timing, paths, signal }: Render, file: string) {
  const count = timing.audio_samples;
  const mix = new Float32Array(count * 2);
  const { voice, music, sfx } = m.audio;
  function samples(id: string) {
    const asset = m.assets[id]!;
    if (asset.type !== "audio") throw new Error("需要音频资产");
    return asset.duration_ms * 48;
  }
  const duck = duckEnvelope(count, voice.map(v => [v.start_ms * 48, v.start_ms * 48 + samples(v.asset)]));

  function add(pcm: Float32Array, start: number, length: number, volume: (i: number) => number) {
    if (!pcm.length) return;
    for (let i = 0; i < length; i++) {
      const to = (i + start) * 2;
      const from = (i * 2) % pcm.length;
      const factor = volume(i);
      mix[to]! += pcm[from]! * factor;
      mix[to + 1]! += pcm[from + 1]! * factor;
    }
  }

  const tracks: (typeof voice[number] | typeof music[number])[] = [...voice, ...sfx, ...music];
  for (const track of tracks) {
    const start = track.start_ms * 48;
    const length = Math.min(count - start, samples(track.asset));
    if (length <= 0) continue;
    const pcm = await decode(paths[track.asset]!, signal, length);
    const level = gain(track.gain_db);
    if ("loop" in track) {
      const depth = 1 - gain(track.duck_db);
      const fade = track.fade_out_ms * 48;
      add(pcm, start, track.loop ? count - start : pcm.length / 2, i => {
        const pos = i + start;
        return level * (1 - depth * duck[pos]!) * Math.min(1, (count - pos) / fade);
      });
    } else add(pcm, start, pcm.length / 2, () => level);
  }

  for (const [index, scene] of m.scenes.entries()) {
    const duration = scene.duration_ms * 48;
    const incoming = scene.transition_in.duration_ms * 48;
    const outgoing = (m.scenes[index + 1]?.transition_in.duration_ms ?? 0) * 48;
    for (const item of scene.layers) {
      const layer = playback(item);
      if (layer.volume_db === null || m.assets[layer.asset]!.type !== "video") continue;
      const path = paths[layer.asset]!;
      const audio = await probe(path, ["-select_streams", "a:0", "-show_entries", "stream=index"], signal);
      if (!audio.streams.length) continue;
      const length = Math.min(duration, shown(layer) * 48);
      if (!length) continue;
      const pcm = await decode(path, signal, length, layer.in_ms * 48, layer.speed);
      const level = gain(layer.volume_db);
      add(pcm, timing.starts_ms[index]! * 48, pcm.length / 2, i =>
        level * Math.min(1, incoming ? i / incoming : 1, outgoing ? (duration - i) / outgoing : 1));
    }
  }
  await writeFile(file, Buffer.from(mix.buffer), { signal, flag: "wx" });
  return mix.some(sample => sample !== 0);
}
