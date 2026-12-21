// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { parseJob } from "../../jobs/protocol.ts";
import { probeRequest } from "./job-fixtures.ts";

const base = "https://storage.example";
const image = base + "/image";
const request = {
  ...probeRequest(base), kind: "still", manifest_url: base + "/manifest",
  output_urls: { image }, still: { format: "png" },
};

it("静态图省略取帧时间时取首帧，清单时长留到下载后校验", () => {
  expect(parseJob(request, false)).toMatchObject({ ...request, still: { format: "png", at_ms: 0 } });
  const still = { format: "png", at_ms: 1000 };
  expect(parseJob({ ...request, still }, false)).toMatchObject({ still });
});

it.each([
  { extra: true }, { transcode: {} }, { manifest_url: undefined }, { manifest_url: "http://localhost" },
  { still: undefined }, { still: {} }, { still: { format: "jpeg" } },
  { still: { format: "png", extra: 1 } }, { output_urls: {} }, { output_urls: { image, video: image } },
  { output_urls: { image: "file:///tmp/out.png" } },
  ...[-1, 1.5, "0", null, Number.MAX_SAFE_INTEGER + 1].map(at_ms => ({ still: { format: "png", at_ms } })),
])("静态图拒绝缺项、未知字段或越界值 %j", patch => {
  expect(() => parseJob({ ...request, ...patch }, false)).toThrow();
});
