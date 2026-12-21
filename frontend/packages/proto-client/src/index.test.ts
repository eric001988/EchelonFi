import { describe, expect, it } from "vitest";
import { ECHELON_PREFIX } from "./index.js";

describe("proto-client namespaces", () => {
  it("不包含业务版本号且不含 internal 暴露前缀", () => {
    const prefixes = Object.values(ECHELON_PREFIX);
    for (const prefix of prefixes) {
      expect(prefix).not.toMatch(/\/v\d+/i);
      expect(prefix).not.toContain("internal");
    }
  });
});
