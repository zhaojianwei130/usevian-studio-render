// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { invalid } from "../manifest/errors.ts";
import { ffmpegBin } from "../lib/ffmpeg-path.ts";

export type ColorTags = {
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
};

export const colorFields = "color_primaries,color_transfer,color_space,color_range";

// 回调保留源信息，缺失时的渲染默认值不能被当作实测标签。
export function streamColor(stream?: ColorTags) {
  const known = (value?: string) => value && value !== "unknown" ? value : null;
  const color = stream ? {
    primaries: known(stream.color_primaries),
    transfer: known(stream.color_transfer),
    matrix: known(stream.color_space),
    range: known(stream.color_range),
  } : null;
  return { color, hdr: color?.transfer === "smpte2084" || color?.transfer === "arib-std-b67" };
}

// 每份清单只在遇到 HDR 时查询一次实际的 FFmpeg 构建，避免给 SDR 作业增加进程。
export function videoColors(signal: AbortSignal) {
  let filters: Promise<string> | undefined;
  return async ({ color, hdr }: ReturnType<typeof streamColor>, path: string) => {
    const matrix = color?.matrix ?? "bt709";
    const range = color?.range === "pc" ? "pc" : "tv";
    const primaries = color?.primaries ?? "bt709";
    const transfer = color?.transfer ?? "bt709";
    // 只把已知枚举写进滤镜图。FFmpeg 7.1 的 scale 用 bt2020 表示非恒定亮度矩阵。
    if (!["bt709", "bt470bg", "smpte170m", "bt2020nc", "fcc", "smpte240m", "gbr"].includes(matrix)
      || !["bt709", "bt470m", "bt470bg", "smpte170m", "smpte240m", "bt2020", "smpte431", "smpte432", "film"].includes(primaries)) {
      invalid(path, "unsupported_feature");
    }
    if (hdr) {
      filters ??= promisify(execFile)(ffmpegBin(), ["-hide_banner", "-filters"], { signal }).then(r => r.stdout);
      const available = await filters;
      if (!/\bzscale\s+V->V/.test(available) || !/\btonemap\s+V->V/.test(available)) {
        invalid(path, "unsupported_feature");
      }
      // 7.1 实测仅指定输入标签时缺标签流可能报 no path，故同时指定浮点 RGB
      // 的目标原色与矩阵。先转线性光做 Hable 映射，回到 8 位 sRGB 再参与合成。
      // 线性化后滤镜无法从传输标签推断峰值。以 100 nit 为单位，PQ 取 10000，HLG 取 1000 nit。
      const peak = transfer === "smpte2084" ? 100 : 10;
      const input = `matrixin=${matrix}:primariesin=${primaries}:transferin=${transfer}:rangein=${range === "pc" ? "full" : "limited"}`;
      return {
        before: `zscale=${input}:matrix=gbr:primaries=bt709:transfer=linear:range=full:npl=100,` +
          `format=gbrpf32le,tonemap=tonemap=hable:peak=${peak}:desat=2,zscale=transfer=iec61966-2-1:range=full,format=gbrp`,
        scale: "",
      };
    }

    // 通常的 SDR 视频按显示端 RGB 码值合成，避免给 709 往返附加一轮伽马变化。
    // 其他原色或曲线先在高位深下转换，避免在中间步骤再次抽样色度。
    const standard = ["bt709", "smpte170m", "bt2020-10", "bt2020-12"].includes(transfer);
    if (primaries !== "bt709" || !(standard || transfer === "iec61966-2-1")) {
      if (!standard && !["iec61966-2-1", "linear", "gamma22", "gamma28", "smpte240m", "iec61966-2-4"].includes(transfer)) {
        invalid(path, "unsupported_feature");
      }
      return {
        before: `colorspace=ispace=${matrix}:iprimaries=${primaries}:itrc=${transfer}:irange=${range}:` +
          `space=bt709:primaries=bt709:trc=${standard ? "bt709" : "srgb"}:range=tv:format=yuv444p12`,
        scale: ":in_color_matrix=bt709:in_range=tv",
      };
    }
    // FFmpeg 7.1 实测 trim/tpad/fps 后，缺标签的 709 限幅色块 (32,223,80)
    // 经默认 scale 到 rgb24 和 gbrp 均为 (47,252,83)，显式指定矩阵和范围
    // 得 (32,222,79)。前景和模糊背景都要在第一次转 RGB 的 scale 指定。
    // 7.1 的 scale 不接受 bt470bg 字面量，两个 601 矩阵都用 bt601。
    const name = matrix === "bt470bg" || matrix === "smpte170m" ? "bt601" : matrix === "bt2020nc" ? "bt2020" : matrix;
    return { before: "", scale: matrix === "gbr" ? "" : `:in_color_matrix=${name}:in_range=${range}` };
  };
}
