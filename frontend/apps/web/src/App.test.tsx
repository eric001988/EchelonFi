import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TerminalHome } from "./App.js";

describe("web TerminalHome", () => {
  it("渲染量化终端骨架并绑定隔离端口 5280", () => {
    const html = renderToStaticMarkup(<TerminalHome />);
    expect(html).toContain("EchelonFi Terminal");
    expect(html).toContain("127.0.0.1:5280");
    expect(html).not.toMatch(/\/v\d+/i);
  });
});
