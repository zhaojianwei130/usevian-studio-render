import { writeFile } from "node:fs/promises";
import { shown } from "../manifest/timeline.ts";
import { playback } from "./layers.ts";
import { ffmpeg, localInput, probe, quiet, type Render } from "./local.ts";
import { runMedia } from "../lib/media-process.ts";

const gain = (db: number) => 10 ** (db / 20);

// 拼接的 TS 在段首可能回退到旧时间戳。仅回退时让新段接续上一帧末尾，
// 保留首帧绝对时间和段内间隙。寄存器 0 存本段偏移，1 存上一帧时长。
const continuousTs = "asetpts='if(lt(PTS,PREV_INPTS),st(0,PREV_OUTPTS+ld(1)-PTS));st(1,NB_SAMPLES/SR/TB);PTS+ld(0)'";

// 统一成双声道浮点 PCM 后按采样混合。变速用重解释采样率，保留音高变化。
// origin 是音轨起点的绝对 48 kHz 采样序号，start 是剪入点相对音轨起点的采样数。
// 保留输入时间戳，避免 FFmpeg 按所选流重新校正起点，导致 MPEG-TS 和多音轨错位。
// first_pts 按输入采样率计数，先统一到 48 kHz 再对齐，非 48 kHz 素材才不会错位。
async function decode(path: string, signal: AbortSignal, count: number, start = 0, speed = 1,
  timing?: { origin: number; mpegts: boolean }) {
  const trim = Math.max(0, start);
  const filters = [
    "aresample=48000",
    ...(timing?.mpegts ? [continuousTs] : []),
    ...(timing ? [`aresample=48000:first_pts=${timing.origin}`] : []),
    ...(start < 0 ? [`adelay=delays=${-start}S:all=1`] : []),
    `atrim=start_sample=${trim}:end_sample=${trim + Math.ceil(count * speed)}`,
    `asetrate=${Math.round(48000 * speed)}`, "aresample=48000", `atrim=end_sample=${count}`,
  ];
  const { stdout } = await runMedia(ffmpeg(), [
    ...quiet, ...(timing ? ["-copyts"] : []), ...localInput, "-i", path, "-map", "0:a:0", "-af", filters.join(","),
    "-ac", "2", "-f", "f32le", "pipe:1",
  ], { signal, encoding: "buffer", maxBuffer: count * 8 + 8192 });
  return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
}

// 视频帧按视频流的起始时间戳定位（decoder.ts），原声也要从同一零点起算，
// 否则音频流晚于或早于视频流开始时会整体错位。
export async function decodeLayerAudio(path: string, signal: AbortSignal, count: number, start: number, speed: number) {
  const info: { streams: { codec_type?: string; start_time?: string }[]; format?: { format_name?: string } } =
    await probe(path, ["-show_entries", "stream=codec_type,start_time:format=format_name"], signal);
  const audio = info.streams.find(s => s.codec_type === "audio");
  if (!audio) return null;
  const video = Number(info.streams.find(s => s.codec_type === "video")?.start_time);
  const origin = Number.isFinite(video) ? Math.round(video * 48000) : 0;
  const first = Number(audio.start_time);
  const offset = Number.isFinite(first) ? Math.round(first * 48000) - origin : 0;
  // 音轨在所需区间之后才开始时不解码，原声留空。
  if (offset >= start + Math.ceil(count * speed)) return new Float32Array(0);
  // first_pts 的补偿可能忽略 1 毫秒的偏差。变速前按采样裁剪或只补剪入点之后的空白。
  return decode(path, signal, count, start - offset, speed, {
    origin: origin + offset, mpegts: info.format?.format_name === "mpegts",
  });
}

export function duckEnvelope(count: number, ranges: [number, number][]) {
  const envelope = new Float32Array(count);
  const ramp = 150 * 48;
  // 重叠或相接的配音先合并成一段：区间并集的包络与逐段取最大值相同，
  // 计算量只和总时长有关，不会因为大量重叠配音逐条重复遍历而长时间阻塞事件循环。
  const merged: [number, number][] = [];
  for (const [a, b] of ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  // 两段之间越靠近哪一端，该端的闪避就越深。按空隙中点分界，避免密集短配音反复遍历相邻斜坡。
  let left = 0;
  for (const [index, [a, b]] of merged.entries()) {
    const next = merged[index + 1];
    const right = next ? Math.ceil((b + next[0]) / 2) : count;
    const end = Math.min(count, right, b + ramp);
    for (let i = Math.max(0, left, a - ramp); i < end; i++) {
      envelope[i] = Math.min(1, 1 + (i - a) / ramp, 1 + (b - i) / ramp);
    }
    left = right;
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
  // 只有音乐会被闪避，没有音乐时不必计算包络。
  const duck = music.length ? duckEnvelope(count, voice.map(v => [v.start_ms * 48, v.start_ms * 48 + samples(v.asset)]))
    : new Float32Array(0);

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
      const length = Math.min(duration, shown(layer) * 48);
      if (!length) continue;
      const pcm = await decodeLayerAudio(paths[layer.asset]!, signal, length, layer.in_ms * 48, layer.speed);
      if (!pcm) continue;
      const level = gain(layer.volume_db);
      add(pcm, timing.starts_ms[index]! * 48, pcm.length / 2, i =>
        level * Math.min(1, incoming ? i / incoming : 1, outgoing ? (duration - i) / outgoing : 1));
    }
  }
  await writeFile(file, Buffer.from(mix.buffer), { signal, flag: "wx" });
  return mix.some(sample => sample !== 0);
}
