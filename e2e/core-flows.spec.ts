import { expect, test } from "@playwright/test";

const WEB_URL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:5280";
const ADMIN_URL = process.env.E2E_ADMIN_URL ?? "http://127.0.0.1:5281";
const GATEWAY_URL = process.env.E2E_GATEWAY_URL ?? "http://127.0.0.1:4200";

const SHORT_ADDRESS_PATTERN = /^0x[0-9a-fA-F]+\.\.\.[0-9a-fA-F]+$/;

test.describe("EchelonFi 核心业务流 E2E", () => {
  test("流 1：用户端代理连通、顶栏三步引导与锦鲤池过滤多选", async ({ page, request }) => {
    const jwksResp = await request.get(`${WEB_URL}/.well-known/jwks.json`);
    expect(jwksResp.status()).toBe(200);
    const jwks = (await jwksResp.json()) as { keys?: unknown[] };
    expect(Array.isArray(jwks.keys)).toBe(true);

    const radarResp = await request.post(
      `${WEB_URL}/echelon.public.RadarPublicService/ListLeaderboard`,
      {
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        data: {
          signalNetwork: "NETWORK_MODE_MAINNET",
          pagination: { pageSize: 50 },
        },
      },
    );
    expect(radarResp.status()).toBe(200);
    const radarBody = (await radarResp.json()) as Record<string, unknown>;
    expect(typeof radarBody).toBe("object");
    expect(radarBody).not.toBeNull();

    await page.goto(WEB_URL);

    // 顶栏连接钱包入口与三步静默引导条
    await expect(page.getByTestId("topbar-connect-wallet")).toBeVisible();
    await expect(page.getByRole("button", { name: "1. 开户" })).toBeVisible();
    await expect(page.getByRole("button", { name: "2. 充值" })).toBeVisible();
    await expect(page.getByRole("button", { name: "3. 一键跟单" })).toBeVisible();

    // 进入本地演示会话，验证顶栏主地址与 USDC 余额渲染及步骤状态刷新
    await page.getByTestId("topbar-connect-wallet").click();
    await expect(page.getByRole("dialog", { name: "钱包连接与账户资金" })).toBeVisible();
    await page.getByRole("button", { name: /进入本地演示体验/ }).click();

    await expect(page.getByTestId("topbar-wallet-summary")).toBeVisible();
    const walletAddrText = (await page.getByTestId("topbar-wallet-address").innerText()).trim();
    expect(walletAddrText).toMatch(SHORT_ADDRESS_PATTERN);
    await expect(page.getByTestId("topbar-usdc-balance")).toContainText("$");
    await expect(page.getByRole("button", { name: "开户（已完成）" })).toBeVisible();
    await expect(page.getByRole("button", { name: "充值（已完成）" })).toBeVisible();

    // 锦鲤池断言：仅展示近 7 天 >=20 笔活跃账号、零 eliminated、零异常数值、地址缩短
    const rows = page.getByTestId("radar-trader-row");
    const rowCount = await rows.count();
    expect(rowCount).toBeGreaterThan(0);

    const tableText = await page.locator("table").first().innerText();
    expect(tableText).not.toMatch(/eliminated/i);
    expect(tableText).not.toMatch(/0xdead/i);
    expect(tableText).not.toContain("∞");
    expect(tableText).not.toContain("Infinity");
    expect(tableText).not.toContain("NaN");

    const pfCells = page.getByTestId("radar-profit-factor");
    const pfCount = await pfCells.count();
    expect(pfCount).toBe(rowCount);
    for (let i = 0; i < pfCount; i += 1) {
      const pfText = (await pfCells.nth(i).innerText()).trim();
      expect(pfText).not.toContain("∞");
      expect(pfText).not.toContain("Infinity");
      expect(pfText).not.toContain("NaN");
    }

    for (let i = 0; i < rowCount; i += 1) {
      const row = rows.nth(i);
      const addrText = (await row.locator("td").nth(1).innerText()).trim();
      expect(addrText).toMatch(SHORT_ADDRESS_PATTERN);

      const tradesText = (await row.locator("td").nth(4).innerText()).trim();
      const tradesMatch = tradesText.match(/(\d+)\s*笔/);
      expect(tradesMatch).not.toBeNull();
      expect(Number(tradesMatch?.[1] ?? 0)).toBeGreaterThanOrEqual(20);
    }

    // 多选锦鲤交互：至少额外勾选两位未选中锦鲤
    const unselectedButtons = page.locator(
      '[data-testid="radar-trader-row"] button[aria-pressed="false"]',
    );
    const availableToSelect = await unselectedButtons.count();
    const toSelect = Math.min(2, availableToSelect);
    for (let i = 0; i < toSelect; i += 1) {
      await unselectedButtons.first().click();
    }
    const selectedCount = await page
      .locator('[data-testid="radar-trader-row"] button[aria-pressed="true"]')
      .count();
    expect(selectedCount).toBeGreaterThanOrEqual(Math.min(2, rowCount));
  });

  test("流 2：跟单控制台仓位模式条件显隐与决策详情抽屉", async ({ page }) => {
    await page.goto(WEB_URL);
    await page.getByRole("button", { name: /一键智能跟单/ }).click();

    await expect(page.getByText("一键智能跟单控制台")).toBeVisible();

    // 切至「固定保证金」，确认「单笔开仓保证金」输入框显示
    await page.getByTestId("sizing-mode-fixed").click();
    await expect(page.getByTestId("fixed-margin-field")).toBeVisible();
    await expect(page.getByLabel("单笔开仓保证金 (USDC)")).toBeVisible();

    // 切换至「按比例跟随」，断言「单笔开仓保证金」输入框消失
    await page.getByTestId("sizing-mode-proportional").click();
    await expect(page.getByTestId("fixed-margin-field")).toHaveCount(0);
    await expect(page.getByLabel("单笔开仓保证金 (USDC)")).toHaveCount(0);
    await expect(page.getByTestId("proportional-ratio-field")).toBeVisible();

    // 切回「固定保证金」，断言重新显示
    await page.getByTestId("sizing-mode-fixed").click();
    await expect(page.getByTestId("fixed-margin-field")).toBeVisible();
    await expect(page.getByLabel("单笔开仓保证金 (USDC)")).toBeVisible();

    // 若有决策记录则打开详情抽屉，校验 Prompt 原文与模型 JSON 响应
    const detailButtons = page.getByRole("button", { name: "查看详情" });
    if ((await detailButtons.count()) > 0) {
      await detailButtons.first().click();

      const drawer = page.getByTestId("decision-detail-drawer");
      await expect(drawer).toBeVisible();

      const promptText = (await page.getByTestId("decision-prompt-text").innerText()).trim();
      expect(promptText.length).toBeGreaterThan(0);

      const jsonText = (await page.getByTestId("decision-response-json").innerText()).trim();
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      expect(typeof parsed).toBe("object");
      expect(parsed).not.toBeNull();
      expect(parsed).toHaveProperty("action");

      await drawer.getByRole("button", { name: "关闭", exact: true }).click();
      await expect(drawer).toHaveCount(0);
    }
  });

  test("流 3：多锦鲤组合历史回测手动启动、暂停恢复与布局顺序断言", async ({ page }) => {
    await page.goto(WEB_URL);
    await page.getByRole("button", { name: /组合历史回测/ }).click();

    // 断言默认不自动开跑（idle）
    await expect(page.getByText("待手动启动")).toBeVisible();
    const progressbar = page.getByRole("progressbar", { name: "回测执行进度" });
    await expect(progressbar).toHaveAttribute("aria-valuenow", "0");
    await expect(page.getByText(/尚未启动回测/)).toBeVisible();

    // 手动点击「开始组合回测」
    await page.getByTestId("start-backtest-btn").click();
    await expect(page.getByText("回测运行中")).toBeVisible();

    // 断言进度条与「无模型盲跟 vs 带快速决策模型」汇总对比卡片
    await expect(progressbar).toBeVisible();
    await expect
      .poll(async () => Number(await progressbar.getAttribute("aria-valuenow")))
      .toBeGreaterThan(0);
    await expect(page.getByText("无模型盲跟")).toBeVisible();
    await expect(page.getByText("带快速决策模型")).toBeVisible();
    await expect(page.getByText("Alpha 收益差")).toBeVisible();

    // 测试暂停与恢复按钮
    const pauseBtn = page.getByRole("button", { name: "暂停回测" });
    if (await pauseBtn.isVisible()) {
      await pauseBtn.click();
      await expect(page.getByText("已暂停")).toBeVisible();
      await page.getByRole("button", { name: "恢复回测" }).click();
      await expect(page.getByText(/回测运行中|已完成/)).toBeVisible();
    }

    // 断言交易记录表已渲染真实记录
    const tradesSection = page.getByTestId("backtest-trades-section");
    const klineSection = page.getByTestId("backtest-kline-section");
    await expect(tradesSection.locator("tbody tr").first()).not.toContainText("尚未启动回测");
    await expect(klineSection.getByRole("img", { name: "K 线与回测买卖点标记图" })).toBeVisible();

    // 断言交易记录表在 DOM 顺序与纵坐标中均严格位于 K 线画布上方
    const isTradesBeforeKlineInDom = await tradesSection.evaluate(
      (tradesEl, klineEl) => {
        if (!klineEl) return false;
        return Boolean(
          tradesEl.compareDocumentPosition(klineEl) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      },
      await klineSection.elementHandle(),
    );
    expect(isTradesBeforeKlineInDom).toBe(true);

    const tradesBox = await tradesSection.boundingBox();
    const klineBox = await klineSection.boundingBox();
    expect(tradesBox).not.toBeNull();
    expect(klineBox).not.toBeNull();
    expect((tradesBox?.y ?? 0) + (tradesBox?.height ?? 0)).toBeLessThanOrEqual(
      (klineBox?.y ?? 0) + 1,
    );
  });

  test("流 4：管理后台物理隔离与 6 大治理模块全量巡检", async ({ page }) => {
    await page.goto(ADMIN_URL);

    // 隔离边界标识
    await expect(page.getByText("EchelonFi Admin", { exact: true })).toBeVisible();
    await expect(page.getByText("127.0.0.1:5281")).toBeVisible();
    await expect(page.getByText("已物理阻断")).toBeVisible();
    await expect(page.getByText("public / admin")).toBeVisible();

    const sidebarNav = page.getByRole("navigation", { name: "治理模块导航" });

    // 1. 系统总览与双口径磁盘水位告警色标
    await expect(page.getByRole("heading", { name: "系统总览与存储水位" })).toBeVisible();
    const diskRows = page.locator("[data-disk-level]");
    expect(await diskRows.count()).toBeGreaterThanOrEqual(2);
    const levels = await diskRows.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-disk-level") ?? ""),
    );
    expect(levels).toContain("circuit_break");
    expect(new Set(levels).size).toBeGreaterThanOrEqual(2);
    await expect(page.getByText("ClickHouse 视角：").first()).toBeVisible();
    await expect(page.getByText("宿主机 statfs：").first()).toBeVisible();

    // 2. 锦鲤雷达治理
    await sidebarNav.getByRole("button", { name: /锦鲤雷达/ }).click();
    await expect(page.getByRole("heading", { name: "锦鲤雷达治理" })).toBeVisible();

    // 3. 情报采集治理 + 热配置保存二次确认弹窗
    await sidebarNav.getByRole("button", { name: /情报治理/ }).click();
    await expect(page.getByRole("heading", { name: "情报采集治理" })).toBeVisible();
    await page.getByRole("button", { name: "校验并提交热更新" }).click();

    const configDialog = page.getByRole("dialog");
    await expect(configDialog).toBeVisible();
    await expect(configDialog.getByRole("heading", { name: /确认热更新/ })).toBeVisible();
    await expect(configDialog.getByText("expected_config_digest 乐观并发校验")).toBeVisible();
    await expect(configDialog.locator("#confirm-expected-digest")).toBeVisible();
    await configDialog.getByRole("button", { name: "取消" }).click();
    await expect(configDialog).toHaveCount(0);

    // 4. 决策 Prompt Skill 与配额
    await sidebarNav.getByRole("button", { name: /决策与配额/ }).click();
    await expect(page.getByRole("heading", { name: "决策 Prompt Skill 与配额" })).toBeVisible();

    // 5. AI 研究中心与提案审批 + expected_digest 审批二次确认弹窗
    await sidebarNav.getByRole("button", { name: /研究与审批/ }).click();
    await expect(page.getByRole("heading", { name: "AI 研究中心与提案审批" })).toBeVisible();
    await page.getByRole("button", { name: "待审批", exact: true }).click();
    await page.getByRole("button", { name: /审批发布 \(expected_digest\)/ }).click();

    const approveDialog = page.getByRole("dialog");
    await expect(approveDialog).toBeVisible();
    await expect(approveDialog.getByRole("heading", { name: /审批发布提案/ })).toBeVisible();
    await expect(approveDialog.locator("#confirm-expected-digest")).toBeVisible();
    const confirmApproveBtn = approveDialog.getByRole("button", { name: "确认审批发布" });
    await expect(confirmApproveBtn).toBeDisabled();
    await approveDialog.getByRole("button", { name: "填入当前摘要" }).click();
    await expect(confirmApproveBtn).toBeEnabled();
    await approveDialog.getByRole("button", { name: "取消" }).click();
    await expect(approveDialog).toHaveCount(0);

    // 6. 运维告警、DLQ 与 30d Agent 健康监控表物理无私钥/密文字段
    await sidebarNav.getByRole("button", { name: /告警与 DLQ/ }).click();
    await expect(page.getByRole("heading", { name: "运维告警、DLQ 与 Agent 监控" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "30d Agent 过期倒计时健康表" })).toBeVisible();
    await expect(page.getByText("零私钥 / 零密文物理隔离展示")).toBeVisible();

    const agentTable = page.locator("table").filter({ hasText: "Agent 地址（脱敏）" });
    await expect(agentTable).toBeVisible();
    const agentTableText = await agentTable.innerText();
    expect(agentTableText).not.toMatch(/private[_-]?key/i);
    expect(agentTableText).not.toMatch(/ciphertext/i);
    expect(agentTableText).not.toMatch(/encrypted[_-]?key/i);
    expect(agentTableText).not.toMatch(/secret[_-]?key/i);
    expect(agentTableText).not.toMatch(/mnemonic/i);
  });

  test("流 5：真实网关拒绝 URL 查询参数令牌与情报实时流安全展示筛选", async ({ page, request }) => {
    const wsRejectResp = await request.get(
      `${GATEWAY_URL}/ws/stream?token=dummy-invalid-query-token`,
      { maxRedirects: 0 },
    );
    expect(wsRejectResp.status()).toBe(400);

    await page.goto(WEB_URL);
    await page.getByRole("button", { name: /市场情报与实时流/ }).click();

    expect(page.url()).not.toContain("token=");
    await expect(page.getByText("/ws/stream 实时流")).toBeVisible();
    await expect(page.getByText(/绝不在 URL 查询参数中拼接令牌/)).toBeVisible();

    const allArticles = page.locator("article");
    const totalCount = await allArticles.count();
    expect(totalCount).toBeGreaterThan(0);

    await page.getByRole("button", { name: "链上资金", exact: true }).click();
    const filteredCount = await allArticles.count();
    expect(filteredCount).toBeGreaterThan(0);
    expect(filteredCount).toBeLessThanOrEqual(totalCount);

    await page.getByRole("button", { name: "全部", exact: true }).click();
    await expect(allArticles).toHaveCount(totalCount);
  });
});
