// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { readAigc, writeAigc } from "../png-text.ts";

it("清除旧文本和时间，只回读一个未压缩的 AIGC 原文，拒绝损坏或缺失的块", async () => {
  const { stdout } = await promisify(execFile)(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x160", "-frames:v", "1",
    "-pix_fmt", "rgb24", "-c:v", "png", "-f", "image2pipe", "pipe:1",
  ], { encoding: "buffer" });
  expect(() => readAigc(stdout)).toThrow();
  function extra(type: string, data: Buffer) {
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const content = Buffer.concat([Buffer.from(type), data]);
    crc.writeUInt32BE(crc32(content));
    return Buffer.concat([length, content, crc]);
  }
  const old = writeAigc(stdout, '{"label":"旧"}');
  const dirty = Buffer.concat([old.subarray(0, -12),
    extra("tEXt", Buffer.from("Title\0old")), extra("zTXt", Buffer.from("Title\0\0")),
    extra("tIME", Buffer.of(7, 234, 1, 1, 0, 0, 0)), old.subarray(-12)]);
  const raw = ' { "label": "合成图🌟" }\n';
  const clean = writeAigc(dirty, raw);
  expect(readAigc(clean)).toBe(raw);
  expect(clean).toEqual(writeAigc(stdout, raw));
  expect(() => readAigc(writeAigc(stdout, "无效"))).toThrow();
  expect(() => readAigc(clean.subarray(0, -1))).toThrow();
  clean[clean.indexOf(raw)] = 10;
  expect(() => readAigc(clean)).toThrow(/校验/);
});
