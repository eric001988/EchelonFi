import { expect, test } from "@playwright/test";

test("量化终端首页可访问（占位，待 Phase 1 联调启用）", async ({ page }) => {
  test.skip(process.env.E2E_ENABLE_SMOKE !== "1", "Phase 0 骨架占位，尚未启动网关与浏览器内核。");

  await page.goto("/");
  await expect(page.getByRole("heading", { name: /EchelonFi Terminal/i })).toBeVisible();
});
