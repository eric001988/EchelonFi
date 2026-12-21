import { describe, expect, it } from "vitest";
import { ADMIN_ROUTES, ADMIN_SERVICES } from "./admin.js";
import * as appMod from "./app.js";
import { APP_ROUTES, APP_SERVICES } from "./app.js";
import { ECHELON_PREFIX, OPEN_SLIPPAGE_BAND_BPS } from "./index.js";
import * as publicMod from "./public.js";
import { PUBLIC_ROUTES, PUBLIC_SERVICES } from "./public.js";
import * as streamMod from "./stream.js";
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

  it("public/app/stream 物理导出严格隔离 admin 与 internal 符号", () => {
    for (const mod of [publicMod, appMod, streamMod]) {
      for (const exportName of Object.keys(mod)) {
        expect(exportName.toLowerCase()).not.toContain("admin");
        expect(exportName.toLowerCase()).not.toContain("internal");
      }
    }
    expect(PUBLIC_SERVICES.auth.typeName).toBe("echelon.public.AuthService");
    expect(APP_SERVICES.backtest.methods.watchBacktestJob.kind).toBe("server_streaming");
    expect(APP_SERVICES.streamTicket.methods.watchMyEvents.kind).toBe("server_streaming");
    expect(ADMIN_SERVICES.ops.methods.watchJobLogs.kind).toBe("server_streaming");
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
