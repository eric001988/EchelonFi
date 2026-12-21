import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminConsole } from "./App.js";

describe("admin AdminConsole", () => {
  it("渲染治理控制台骨架并绑定隔离端口 5281", () => {
    const html = renderToStaticMarkup(<AdminConsole />);
    expect(html).toContain("EchelonFi Admin Console");
    expect(html).toContain("127.0.0.1:5281");
    expect(html).not.toMatch(/\/v\d+/i);
  });
});
