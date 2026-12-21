import { expect, test } from "@playwright/test";

const WEB_URL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:5280";
const ADMIN_URL = process.env.E2E_ADMIN_URL ?? "http://127.0.0.1:5281";

test("冒烟：量化终端与管理后台双端可访问且网关代理连通", async ({ page, request }) => {
  test.skip(process.env.E2E_ENABLE_SMOKE !== "1", "未设置 E2E_ENABLE_SMOKE=1，跳过实跑冒烟用例。");

  const jwksResp = await request.get(`${WEB_URL}/.well-known/jwks.json`);
  expect(jwksResp.status()).toBe(200);
  const jwksBody = (await jwksResp.json()) as { keys?: unknown[] };
  expect(Array.isArray(jwksBody.keys)).toBe(true);

  await page.goto(WEB_URL);
  await expect(page.getByText("EchelonFi", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /锦鲤池雷达/ })).toBeVisible();

  await page.goto(ADMIN_URL);
  await expect(page.getByText("EchelonFi Admin", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "系统总览与存储水位" })).toBeVisible();
});
