// SPDX-License-Identifier: AGPL-3.0-only
import { crc32 } from "node:zlib";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// 关键字终止符、压缩标志、压缩方法、空语言标签和空译名。
const prefix = Buffer.from("AIGC\0\0\0\0\0");

function chunk(type: string, data: Buffer) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length);
  block.write(type, 4, "latin1");
  data.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

// 只处理本服务编码的 8 位 RGB PNG。读回时同样检查块边界和校验和，避免把截断文件交给上传器。
function* chunks(png: Buffer) {
  if (!png.subarray(0, 8).equals(signature)) throw new Error("PNG 签名无效");
  let pixels = false;
  for (let pos = 8; pos + 12 <= png.length;) {
    const end = pos + 12 + png.readUInt32BE(pos);
    if (end > png.length) throw new Error("PNG 块不完整");
    const block = png.subarray(pos, end);
    if (crc32(block.subarray(4, -4)) !== png.readUInt32BE(end - 4)) throw new Error("PNG 校验失败");
    const type = block.toString("latin1", 4, 8);
    const data = block.subarray(8, -4);
    if (pos === 8 && (type !== "IHDR" || data.length !== 13 || data[8] !== 8 || data[9] !== 2)) {
      throw new Error("需要 8 位 RGB PNG");
    }
    if (type === "IDAT") pixels = true;
    yield { type, data, block };
    if (type === "IEND") {
      if (!pixels || data.length || end !== png.length) throw new Error("PNG 结束块无效");
      return;
    }
    pos = end;
  }
  throw new Error("PNG 缺少结束块");
}

export function writeAigc(png: Buffer, comment: string) {
  const parts: Buffer[] = [signature];
  for (const { type, block } of chunks(png)) {
    // 只保留必要块，排除编码器附带的文字、时间、透明色和冲突的颜色描述。
    if (type === "IEND") parts.push(chunk("iTXt", Buffer.concat([prefix, Buffer.from(comment)])));
    if (type === "IHDR" || type === "IDAT" || type === "IEND") parts.push(block);
    if (type === "IHDR") parts.push(chunk("sRGB", Buffer.of(0)));
  }
  return Buffer.concat(parts);
}

export function readAigc(png: Buffer) {
  let comment: string | undefined;
  for (const { type, data } of chunks(png)) {
    if (type !== "iTXt" || !data.subarray(0, prefix.length).equals(prefix)) continue;
    if (comment !== undefined) throw new Error("PNG 含多个 AIGC 块");
    comment = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(prefix.length));
  }
  if (!comment) throw new Error("PNG 缺少 AIGC 原文");
  JSON.parse(comment);
  return comment;
}
