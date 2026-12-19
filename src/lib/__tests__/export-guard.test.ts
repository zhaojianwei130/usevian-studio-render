import { describe, it, expect } from "vitest";
import { PLATFORM_SPECS } from "../platform-specs.ts";

describe("PLATFORM_SPECS anti-recompression fields", () => {
  it("every platform declares a usable bitrate line and fps ceiling", () => {
    for (const [key, s] of Object.entries(PLATFORM_SPECS)) {
      expect(s.maxVideoKbps, `${key}.maxVideoKbps`).toBeGreaterThanOrEqual(4000);
      expect(s.maxVideoKbps, `${key}.maxVideoKbps`).toBeLessThanOrEqual(12000);
      expect(s.maxFps, `${key}.maxFps`).toBeGreaterThanOrEqual(30);
    }
  });

  it("douyin uses the community-measured 6000 kbps line", () => {
    expect(PLATFORM_SPECS.douyin!.maxVideoKbps).toBe(6000);
  });
});
