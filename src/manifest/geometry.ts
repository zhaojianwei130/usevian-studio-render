import { round } from "./timeline.ts";

type Size = { width: number; height: number };
type Rect = { x: number; y: number; w: number; h: number };
type Point = { scale: number; cx: number; cy: number };
type Motion = { from: Point; to: Point; easing: string };

export function pixels({ width, height }: Size, { x, y, w, h }: Rect) {
  const left = round(x * width);
  const top = round(y * height);
  return { left, top, width: round((x + w) * width) - left, height: round((y + h) * height) - top };
}

export function ease(name: string, t: number) {
  switch (name) {
    case "linear": return t;
    case "ease_in_cubic": return t ** 3;
    case "ease_out_cubic": return 1 - (1 - t) ** 3;
    case "ease_in_out_cubic": return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
    default: throw new Error("未知缓动函数");
  }
}

export function placement(canvas: Size, src: Size, fit: string, motion?: Motion | null, progress = 0) {
  const q = motion ? ease(motion.easing, Math.max(0, Math.min(progress, 1))) : 0;
  function value(key: keyof Point) {
    if (!motion) return key === "scale" ? 1 : 0.5;
    return motion.from[key] + (motion.to[key] - motion.from[key]) * q;
  }
  const scale = value("scale");
  const ratio = (fit === "cover" ? Math.max : Math.min)(
    canvas.width / src.width, canvas.height / src.height,
  ) * scale;
  const width = src.width * ratio;
  const height = src.height * ratio;
  function offset(target: number, size: number, center: number) {
    const pos = target / 2 - size * center;
    if (fit === "contain") return pos;
    // 模糊填充的前景有一轴可能不足以覆盖画布，此时保留居中的留白。
    if (size < target) return (target - size) / 2;
    return Math.min(0, Math.max(target - size, pos));
  }
  return {
    scale, width, height,
    left: offset(canvas.width, width, value("cx")),
    top: offset(canvas.height, height, value("cy")),
  };
}
