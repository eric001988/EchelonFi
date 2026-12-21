import { describe, expect, it } from "vitest";
import { ADMIN_ROUTES } from "./admin.js";
import { APP_ROUTES } from "./app.js";
import { ECHELON_PREFIX, OPEN_SLIPPAGE_BAND_BPS } from "./index.js";
import { PUBLIC_ROUTES } from "./public.js";
import { WS_STREAM_PATH } from "./stream.js";

function collectRoutes(group: Record<string, Record<string, string>>): string[] {
  return Object.values(group).flatMap((svc) => Object.values(svc));
}

describe("proto-client namespaces", () => {
  it("不包含业务版本号且不含 internal 暴露前缀", () => {
    const prefixes = Object.values(ECHELON_PREFIX);
    for (const prefix of prefixes) {
      expect(prefix).not.toMatch(/\/v\d+/i);
      expect(prefix).not.toContain("internal");
    }
  });

  it("所有导出路由均符合对应权限命名空间且零版本号", () => {
    for (const route of collectRoutes(PUBLIC_ROUTES)) {
      expect(route.startsWith(ECHELON_PREFIX.public)).toBe(true);
      expect(route).not.toMatch(/\/v\d+/i);
    }
    for (const route of collectRoutes(APP_ROUTES)) {
      expect(route.startsWith(ECHELON_PREFIX.app)).toBe(true);
      expect(route).not.toMatch(/\/v\d+/i);
    }
    for (const route of collectRoutes(ADMIN_ROUTES)) {
      expect(route.startsWith(ECHELON_PREFIX.admin)).toBe(true);
      expect(route).not.toMatch(/\/v\d+/i);
    }
    expect(WS_STREAM_PATH).toBe("/ws/stream");
  });

  it("开仓滑点档位与设计规范精确一致", () => {
    expect(OPEN_SLIPPAGE_BAND_BPS).toEqual({
      tight: 30,
      normal: 50,
      wide: 100,
      extended: 150,
    });
  });
});
