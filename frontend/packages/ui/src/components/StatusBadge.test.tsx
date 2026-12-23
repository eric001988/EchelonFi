import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusBadge } from "./StatusBadge.js";

describe("StatusBadge", () => {
  it("渲染状态文案与对应色彩语义", () => {
    const html = renderToStaticMarkup(<StatusBadge tone="online" label="网关在线" />);
    expect(html).toContain("网关在线");
    expect(html).toContain("text-terminal-up");
  });
});
