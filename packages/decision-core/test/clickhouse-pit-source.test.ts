import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDecisionFeatures,
  ClickHousePitSource,
  ClickHouseQueryError,
  createClickHousePitSource,
  DEFAULT_CH_RO_USER,
  HOUR_MS,
  PitViolationError,
  reconstructRoundTrips,
} from '../src/index.js';

const MOCK_TRADER = '0x000000000000000000000000000000000000a11c' as const;
const T0 = Date.UTC(2026, 2, 15, 12, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 15, 12, 0, 0);

function jsonEachRowResponse(rows: readonly Record<string, unknown>[]): Response {
  const body = rows.map((r) => JSON.stringify(r)).join('\n');
  return new Response(body.length > 0 ? `${body}\n` : '', {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

describe('ClickHousePitSource 单元测试与 JS 侧二次防前视断言', () => {
  it('默认使用只读账号 echelon_research_ro，并通过 Header 认证与参数化 SQL 查询', async () => {
    const captured: Array<{ url: string; user: string | null; sql: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        user: headers.get('X-ClickHouse-User'),
        sql: String(init?.body ?? ''),
      });
      return jsonEachRowResponse([]);
    };

    const src = createClickHousePitSource({ fetchImpl: mockFetch });
    assert.equal(src.username, DEFAULT_CH_RO_USER);
    assert.equal(src.username, 'echelon_research_ro');

    await src.whaleFills(MOCK_TRADER, T0 - HOUR_MS, T0);
    await src.closedCandles('BTC', '15m', 10, T0);
    await src.fundingHistory('BTC', T0 - 2 * HOUR_MS, T0);
    await src.fundingAt('BTC', T0);
    await src.positionSnapshotAt(MOCK_TRADER, T0);
    await src.anonymizedIntelWindow(T0, 6 * HOUR_MS, 'altcoin', 'HYPE');
    await src.macroIndexAt('fear_greed_index', T0);

    assert.equal(captured.length, 7);
    for (const c of captured) {
      assert.equal(c.user, 'echelon_research_ro');
      assert.ok(!c.sql.includes('echelonfi_raw'), '严禁在 PIT SQL 中引用 echelonfi_raw');
    }
    const intelCall = captured[5]!;
    assert.ok(intelCall.sql.includes('echelonfi.intel_asset_category_events'));
    assert.ok(intelCall.sql.includes("asset_symbol IN ('MARKET', {coin:String}, {assetTag:String})"));
    assert.ok(intelCall.sql.includes('LIMIT 1 BY item_id'));
    assert.ok(intelCall.sql.includes('event_dedup_bucket'));
    assert.ok(intelCall.sql.includes("impact_scope = 'altcoin_sector'"));
    assert.ok(intelCall.sql.includes('asset_symbol IN ({coin:String}, {assetTag:String})'));
  });

  it('保留 Hyperliquid 原生混合大小写币名（kPEPE / xyz:SoftBank）并为 anonymizedIntelWindow 推导基础 assetTag', async () => {
    const paramsLog: Array<Record<string, string>> = [];
    const mockFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      const rec: Record<string, string> = {};
      u.searchParams.forEach((v, k) => {
        if (k.startsWith('param_')) rec[k.slice(6)] = v;
      });
      paramsLog.push(rec);
      return jsonEachRowResponse([]);
    };

    const src = createClickHousePitSource({ fetchImpl: mockFetch });
    await src.closedCandles('kPEPE', '1h', 5, T0);
    await src.fundingAt('kPEPE', T0);
    await src.closedCandles('xyz:SoftBank', '1h', 5, T0);
    await src.closedCandles('btc', '1h', 5, T0);
    await src.anonymizedIntelWindow(T0, 6 * HOUR_MS, 'altcoin', 'kPEPE');
    await src.anonymizedIntelWindow(T0, 6 * HOUR_MS, 'HIP-3', 'xyz:AMD');

    assert.equal(paramsLog[0]?.coin, 'kPEPE', 'kPEPE 不得被转成 KPEPE');
    assert.equal(paramsLog[1]?.coin, 'kPEPE');
    assert.equal(paramsLog[2]?.coin, 'xyz:SoftBank', 'HIP-3 混合大小写币名必须原样保留');
    assert.equal(paramsLog[3]?.coin, 'BTC', '纯小写 btc 兼容转大写 BTC');
    assert.equal(paramsLog[4]?.coin, 'kPEPE');
    assert.equal(paramsLog[4]?.assetTag, 'PEPE', 'kPEPE 应同步匹配 asset_tags 中的 PEPE');
    assert.equal(paramsLog[5]?.coin, 'xyz:AMD');
    assert.equal(paramsLog[5]?.assetTag, 'AMD', 'xyz:AMD 应同步匹配 asset_tags 中的 AMD');
  });

  it('JS 侧双保险：底层吐出任何越界/未收盘/现货/原文列数据时立即抛出 PitViolationError', async () => {
    const makeSrc = (rows: readonly Record<string, unknown>[]) =>
      new ClickHousePitSource({
        fetchImpl: async () => jsonEachRowResponse(rows),
      });

    // 1. whaleFills 返回 fill_time_ms === asOfMs（应严格 < asOfMs）
    await assert.rejects(
      () =>
        makeSrc([
          {
            tid: '1',
            oid: '1',
            coin: 'BTC',
            market_type: 'perp',
            dex: '',
            side: 'B',
            dir: 'Open Long',
            px: 90000,
            sz: 1,
            notional_usd: 90000,
            start_position: 0,
            closed_pnl: 0,
            fee: 40,
            fee_token: 'USDC',
            crossed: 1,
            is_self_liquidation: 0,
            twap_id: null,
            hash: '',
            fill_time_ms: String(T0),
          },
        ]).whaleFills(MOCK_TRADER, T0 - HOUR_MS, T0),
      PitViolationError,
    );

    // 2. whaleFills 返回 spot 成交
    await assert.rejects(
      () =>
        makeSrc([
          {
            tid: '2',
            oid: '2',
            coin: '@272',
            market_type: 'spot',
            dex: '',
            side: 'B',
            dir: 'Buy',
            px: 10,
            sz: 1,
            notional_usd: 10,
            start_position: 0,
            closed_pnl: 0,
            fee: 0,
            fee_token: 'USDC',
            crossed: 1,
            is_self_liquidation: 0,
            twap_id: null,
            hash: '',
            fill_time_ms: String(T0 - 1000),
          },
        ]).whaleFills(MOCK_TRADER, T0 - HOUR_MS, T0),
      PitViolationError,
    );

    // 3. closedCandles 返回未收盘 is_closed=0 或 openMs + intervalMs > asOfMs
    await assert.rejects(
      () =>
        makeSrc([
          {
            open_time_ms: String(BASE_HOUR),
            close_time_ms: String(BASE_HOUR + HOUR_MS - 1),
            open: 100,
            high: 110,
            low: 90,
            close: 105,
            volume: 10,
            quote_volume: 1050,
            trade_count: 5,
            is_closed: 1,
          },
        ]).closedCandles('BTC', '1h', 5, T0),
      PitViolationError,
    );

    // 4. fundingAt 返回未来 funding_time_ms > asOfMs
    await assert.rejects(
      () =>
        makeSrc([{ funding_time_ms: String(T0 + 1), funding_rate: 0.0001, premium: 0 }]).fundingAt(
          'BTC',
          T0,
        ),
      PitViolationError,
    );

    // 5. positionSnapshotAt 返回未来快照
    await assert.rejects(
      () =>
        makeSrc([
          {
            snapshot_time_ms: String(T0 + 1000),
            account_abstraction: 'disabled',
            account_value: 10000,
            effective_account_value: 10000,
            total_unrealized_pnl: 0,
            unrealized_pnl_ratio: 0,
            perp_unrealized_pnl_ratio: 0,
          },
        ]).positionSnapshotAt(MOCK_TRADER, T0),
      PitViolationError,
    );

    // 6. anonymizedIntelWindow 返回 effective_available_at_ms > asOfMs 或透传 raw_title
    await assert.rejects(
      () =>
        makeSrc([
          {
            event_category: 'macro_rate_cpi',
            impact_scope: 'market_wide',
            max_severity: 3,
            avg_sentiment: -0.5,
            distinct_event_count: 1,
            latest_published_at_ms: String(T0 - 60_000),
            latest_effective_available_at_ms: String(T0 + 60_000),
          },
        ]).anonymizedIntelWindow(T0, 6 * HOUR_MS, 'major', 'BTC'),
      PitViolationError,
    );

    await assert.rejects(
      () =>
        makeSrc([
          {
            event_category: 'macro_rate_cpi',
            impact_scope: 'market_wide',
            max_severity: 2,
            avg_sentiment: 0,
            distinct_event_count: 1,
            latest_published_at_ms: String(T0 - 60_000),
            latest_effective_available_at_ms: String(T0 - 30_000),
            raw_title: 'LEAKED',
          },
        ]).anonymizedIntelWindow(T0, 6 * HOUR_MS, 'major', 'BTC'),
      PitViolationError,
    );

    // 7. macroIndexAt 返回 effective_available_at_ms > asOfMs
    await assert.rejects(
      () =>
        makeSrc([
          {
            index_name: 'fear_greed_index',
            value_num: 25,
            classification: 'fear',
            published_at_ms: String(T0 - 30 * 60_000),
            effective_available_at_ms: String(T0 + 30 * 60_000),
            is_backfilled: 1,
            source: 'alternative_me',
          },
        ]).macroIndexAt('fear_greed_index', T0),
      PitViolationError,
    );
  });
});

describe('ClickHouse 真实实例集成、echelon_research_ro 物理隔离与 Bit-for-Bit 未来投毒不变量测试', () => {
  const chUrl = (process.env.CH_URL ?? 'http://127.0.0.1:18123').replace(/\/+$/, '');
  const adminUser = process.env.CH_USER ?? 'default';
  const adminPassword = process.env.CH_PASSWORD ?? 'echelonfi_ch_dev';
  const roUser = process.env.CH_RO_USER ?? 'echelon_research_ro';
  const roPassword = process.env.CH_RO_PASSWORD ?? 'echelonfi_ro_dev';

  async function execCh(
    sql: string,
    user: string,
    password: string,
  ): Promise<{ status: number; body: string }> {
    const res = await fetch(`${chUrl}/?database=echelonfi`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body: sql,
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: await res.text() };
  }

  async function adminExec(sql: string): Promise<string> {
    const res = await execCh(sql, adminUser, adminPassword);
    if (res.status !== 200) {
      throw new Error(`Admin CH SQL failed (${res.status}): ${res.body}`);
    }
    return res.body;
  }

  async function insertJsonRows(table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;
    const payload = rows.map((r) => JSON.stringify(r)).join('\n');
    await adminExec(`INSERT INTO ${table} FORMAT JSONEachRow\n${payload}`);
  }

  it('物理隔离断言：echelon_research_ro 可查脱敏视图与高速展开表，直查 echelonfi_raw 必须报 ACCESS_DENIED', async () => {
    const okView = await execCh(
      'SELECT count() AS cnt FROM echelonfi.v_intel_media_anonymized FORMAT JSONEachRow',
      roUser,
      roPassword,
    );
    assert.equal(okView.status, 200, `只读账号应可查脱敏视图，实际: ${okView.body}`);

    const okAce = await execCh(
      'SELECT count() AS cnt FROM echelonfi.intel_asset_category_events FORMAT JSONEachRow',
      roUser,
      roPassword,
    );
    assert.equal(okAce.status, 200, `只读账号应可查高速脱敏展开表，实际: ${okAce.body}`);

    const deniedRaw = await execCh(
      'SELECT count() FROM echelonfi_raw.intel_media_items FORMAT JSONEachRow',
      roUser,
      roPassword,
    );
    assert.notEqual(deniedRaw.status, 200, '只读账号绝不允许直查 echelonfi_raw');
    assert.ok(
      deniedRaw.body.includes('ACCESS_DENIED') || deniedRaw.body.includes('Not enough privileges'),
      `预期 ACCESS_DENIED，实际返回: ${deniedRaw.body}`,
    );

    // 确认 ClickHouseQueryError 正确暴露 HTTP 错误状态
    const badSrc = new ClickHousePitSource({
      url: chUrl,
      username: roUser,
      password: 'wrong_password_for_test',
    });
    await assert.rejects(() => badSrc.fundingAt('BTC', T0), ClickHouseQueryError);
  });

  it('全 6 类接口 Bit-for-Bit 未来扰动不变量测试（含改稿媒体防穿透、跨语种去重与自动清理）', async () => {
    // 以当前 ClickHouse 服务器整点前 2 天作为安全基准时刻 t（100% 避开表 TTL 淘汰）
    const nowRes = await adminExec('SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms FORMAT JSONEachRow');
    const serverNowMs = Number((JSON.parse(nowRes.trim()) as { now_ms: string | number }).now_ms);
    const tHour = Math.floor((serverNowMs - 48 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const asOfMs = tHour + 30 * 60_000; // 位于 [tHour, tHour + 1h) 之间（15m 恰好有 [tHour, tHour+15m] 和 [tHour+15m, tHour+30m] 已收盘）

    const testCoin = 'PITTEST999';
    const testTrader = '0x000000000000000000000000000000000000c0de' as const;
    const missingTrader = '0x0000000000000000000000000000000000000000' as const;
    const testIndex = 'pit_test_fear_greed';
    const testItemPrefix = `pit_test_${tHour}_`;
    const itemEditable = `${testItemPrefix}editable_news`;
    const itemZhDup = `${testItemPrefix}zh_same_event`;
    const itemEnDup = `${testItemPrefix}en_same_event`;
    const itemAltSector = `${testItemPrefix}alt_sector`;
    const itemMajorOnly = `${testItemPrefix}major_only`;
    const itemDelayed = `${testItemPrefix}delayed_ingest`;
    const itemFuture = `${testItemPrefix}future_news`;

    const cleanup = async () => {
      await adminExec(
        `ALTER TABLE echelonfi.hl_trader_fills DELETE WHERE trader_address = '${testTrader}' SETTINGS mutations_sync = 1`,
      );
      await adminExec(
        `ALTER TABLE echelonfi.hl_candles DELETE WHERE coin = '${testCoin}' SETTINGS mutations_sync = 1`,
      );
      await adminExec(
        `ALTER TABLE echelonfi.hl_funding_rates DELETE WHERE coin = '${testCoin}' SETTINGS mutations_sync = 1`,
      );
      await adminExec(
        `ALTER TABLE echelonfi.hl_trader_position_snapshots DELETE WHERE trader_address = '${testTrader}' SETTINGS mutations_sync = 1`,
      );
      await adminExec(
        `ALTER TABLE echelonfi.intel_asset_category_events DELETE WHERE startsWith(item_id, '${testItemPrefix}') SETTINGS mutations_sync = 1`,
      );
      await adminExec(
        `ALTER TABLE echelonfi.intel_macro_indices DELETE WHERE index_name = '${testIndex}' SETTINGS mutations_sync = 1`,
      );
    };

    // 防上次异常中断残留
    await cleanup();

    const pitSrc = createClickHousePitSource({
      url: chUrl,
      username: roUser,
      password: roPassword,
      network: 'mainnet',
    });

    try {
      // ================== 阶段 1：写入 <= t 的干净历史基准数据 ==================
      // 1a. 成交（含 2 笔 perp 构成 1 轮闭环 + 1 笔 spot 应被自动过滤）
      await insertJsonRows('echelonfi.hl_trader_fills', [
        {
          network: 'mainnet',
          trader_address: testTrader,
          tid: 900001,
          oid: 500001,
          coin: testCoin,
          market_type: 'perp',
          dex: '',
          side: 'B',
          dir: 'Open Long',
          px: 100,
          sz: 10,
          notional_usd: 1000,
          start_position: 0,
          closed_pnl: 0,
          fee: 0.45,
          fee_token: 'USDC',
          crossed: 1,
          is_self_liquidation: 0,
          liquidated_user: '',
          twap_id: null,
          hash: '0x1',
          is_aggregated: 1,
          fill_time_ms: tHour - 3 * HOUR_MS,
          ingested_at_ms: tHour - 3 * HOUR_MS + 1000,
          source: 'pit_test',
        },
        {
          network: 'mainnet',
          trader_address: testTrader,
          tid: 900002,
          oid: 500002,
          coin: testCoin,
          market_type: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: 110,
          sz: 10,
          notional_usd: 1100,
          start_position: 10,
          closed_pnl: 100,
          fee: -0.1,
          fee_token: 'USDC',
          crossed: 0,
          is_self_liquidation: 0,
          liquidated_user: '',
          twap_id: null,
          hash: '0x2',
          is_aggregated: 1,
          fill_time_ms: tHour - HOUR_MS,
          ingested_at_ms: tHour - HOUR_MS + 1000,
          source: 'pit_test',
        },
        {
          network: 'mainnet',
          trader_address: testTrader,
          tid: 900003,
          oid: 500003,
          coin: '@999',
          market_type: 'spot',
          dex: '',
          side: 'B',
          dir: 'Buy',
          px: 5,
          sz: 100,
          notional_usd: 500,
          start_position: 0,
          closed_pnl: 0,
          fee: 0.1,
          fee_token: 'USDC',
          crossed: 1,
          is_self_liquidation: 0,
          liquidated_user: '',
          twap_id: null,
          hash: '0x3',
          is_aggregated: 1,
          fill_time_ms: tHour - 2 * HOUR_MS,
          ingested_at_ms: tHour - 2 * HOUR_MS + 1000,
          source: 'pit_test',
        },
      ]);

      // 1b. 多周期已收盘 K 线（15m / 1h / 4h）
      const candleRows: Array<Record<string, unknown>> = [];
      // 15m: tHour-30m..tHour+30m 共 4 根已收盘（最后一根在 asOfMs = tHour+30m 恰好收盘）
      for (let i = 0; i < 4; i += 1) {
        const openMs = tHour - 30 * 60_000 + i * 15 * 60_000;
        const closeMs = openMs + 15 * 60_000;
        candleRows.push({
          network: 'mainnet',
          coin: testCoin,
          interval: '15m',
          open_time_ms: openMs,
          close_time_ms: closeMs,
          open: 100 + i,
          high: 101 + i,
          low: 99 + i,
          close: 100.5 + i,
          volume: 100,
          quote_volume: 10000,
          trade_count: 50,
          is_closed: 1,
          ingested_at_ms: closeMs + 1000,
          source: 'pit_test',
        });
      }
      // 1h: 25 根已收盘 K 线截至 tHour（供 V1 buildDecisionFeatures 复验）
      for (let i = 25; i >= 1; i -= 1) {
        const openMs = tHour - i * HOUR_MS;
        const closeMs = openMs + HOUR_MS;
        const px = 100 + (25 - i) * 0.5;
        candleRows.push({
          network: 'mainnet',
          coin: testCoin,
          interval: '1h',
          open_time_ms: openMs,
          close_time_ms: closeMs,
          open: px - 0.2,
          high: px + 0.6,
          low: px - 0.5,
          close: px,
          volume: 500,
          quote_volume: 50000,
          trade_count: 200,
          is_closed: 1,
          ingested_at_ms: closeMs + 1000,
          source: 'pit_test',
        });
      }
      // 4h: 2 根已收盘 K 线
      const t4h = Math.floor(tHour / (4 * HOUR_MS)) * 4 * HOUR_MS;
      for (let i = 2; i >= 1; i -= 1) {
        const openMs = t4h - i * 4 * HOUR_MS;
        const closeMs = openMs + 4 * HOUR_MS;
        candleRows.push({
          network: 'mainnet',
          coin: testCoin,
          interval: '4h',
          open_time_ms: openMs,
          close_time_ms: closeMs,
          open: 98,
          high: 112,
          low: 97,
          close: 110,
          volume: 2000,
          quote_volume: 220000,
          trade_count: 800,
          is_closed: 1,
          ingested_at_ms: closeMs + 1000,
          source: 'pit_test',
        });
      }
      await insertJsonRows('echelonfi.hl_candles', candleRows);

      // 1c. 资金费率历史
      await insertJsonRows('echelonfi.hl_funding_rates', [
        {
          network: 'mainnet',
          coin: testCoin,
          funding_time_ms: tHour - HOUR_MS,
          funding_rate: 0.0001,
          premium: 0.00005,
          ingested_at_ms: tHour - HOUR_MS + 1000,
          source: 'pit_test',
        },
        {
          network: 'mainnet',
          coin: testCoin,
          funding_time_ms: tHour,
          funding_rate: 0.00015,
          premium: 0.00008,
          ingested_at_ms: tHour + 1000,
          source: 'pit_test',
        },
      ]);

      // 1d. 持仓快照（Unified Account 零双算字段）
      await insertJsonRows('echelonfi.hl_trader_position_snapshots', [
        {
          network: 'mainnet',
          trader_address: testTrader,
          snapshot_time_ms: asOfMs - 5 * 60_000,
          ingested_at_ms: asOfMs - 5 * 60_000 + 500,
          account_abstraction: 'unifiedAccount',
          account_value: 50000,
          spot_usdc_usd: 150000,
          spot_usdc_hold_usd: 50000,
          spot_usdc_available_usd: 100000,
          effective_account_value: 150000,
          total_ntl_pos: 100000,
          total_raw_usd: 50000,
          total_margin_used: 20000,
          cross_maintenance_margin_used: 5000,
          withdrawable: 30000,
          total_unrealized_pnl: -4000,
          unrealized_pnl_ratio: -4000 / 150000,
          perp_unrealized_pnl_ratio: -4000 / 50000,
          perp_net_delta_ratio: 1.0,
          spot_non_usdc_ntl_usd: 0,
          spot_perp_hedge_ratio: 0,
          open_positions_count: 1,
          max_position_leverage: 5,
          positions_json: '[]',
          source: 'pit_test',
        },
      ]);

      // 1e. 脱敏分类×资产高速展开表（echelonfi.intel_asset_category_events，绝对不含原文）
      const sharedBucket = `regulatory_enforcement:market_wide::${Math.floor((tHour - 60_000) / 1_800_000)}`;
      await insertJsonRows('echelonfi.intel_asset_category_events', [
        // 不可变首版（稍后会在未来注入同 item_id 改稿 severity=4 验证首版锁定不被覆盖）
        {
          item_id: itemEditable,
          source: 'coindesk_rss',
          asset_symbol: 'MARKET',
          event_category: 'macro_rate_cpi',
          source_category: 'global_media',
          asset_class: 'market_wide',
          impact_scope: 'market_wide',
          severity_level: 2,
          sentiment_score: -0.2,
          event_dedup_bucket: `macro_rate_cpi:market_wide::${Math.floor((tHour - 15 * 60_000) / 1_800_000)}`,
          published_at_ms: tHour - 15 * 60_000,
          ingested_at_ms: tHour - 14 * 60_000,
          effective_available_at_ms: tHour - 14 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        // 中英文两条报道同一事件 -> 同一 event_dedup_bucket，去重计数必须为 1
        {
          item_id: itemEnDup,
          source: 'coindesk_rss',
          asset_symbol: 'MARKET',
          event_category: 'regulatory_enforcement',
          source_category: 'global_media',
          asset_class: 'market_wide',
          impact_scope: 'market_wide',
          severity_level: 3,
          sentiment_score: -0.6,
          event_dedup_bucket: sharedBucket,
          published_at_ms: tHour - 60_000,
          ingested_at_ms: tHour,
          effective_available_at_ms: tHour,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        {
          item_id: itemZhDup,
          source: 'odaily_rss',
          asset_symbol: 'MARKET',
          event_category: 'regulatory_enforcement',
          source_category: 'zh_flash',
          asset_class: 'market_wide',
          impact_scope: 'market_wide',
          severity_level: 3,
          sentiment_score: -0.6,
          event_dedup_bucket: sharedBucket,
          published_at_ms: tHour - 30_000,
          ingested_at_ms: tHour + 10_000,
          effective_available_at_ms: tHour + 10_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        // altcoin_sector 分支验证
        {
          item_id: itemAltSector,
          source: 'theblock_rss',
          asset_symbol: 'MARKET',
          event_category: 'market_structure_other',
          source_category: 'global_media',
          asset_class: 'altcoin',
          impact_scope: 'altcoin_sector',
          severity_level: 2,
          sentiment_score: -0.3,
          event_dedup_bucket: `market_structure_other:altcoin_sector::${Math.floor(tHour / 1_800_000)}`,
          published_at_ms: tHour - 10 * 60_000,
          ingested_at_ms: tHour - 9 * 60_000,
          effective_available_at_ms: tHour - 9 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        // major_only 分支验证（查询 altcoin 时不应命中，查询 major 时命中）
        {
          item_id: itemMajorOnly,
          source: 'blockworks_rss',
          asset_symbol: 'MARKET',
          event_category: 'etf_or_institutional_flow',
          source_category: 'global_media',
          asset_class: 'major',
          impact_scope: 'major_only',
          severity_level: 2,
          sentiment_score: 0.5,
          event_dedup_bucket: `etf_or_institutional_flow:major_only::${Math.floor(tHour / 1_800_000)}`,
          published_at_ms: tHour - 10 * 60_000,
          ingested_at_ms: tHour - 9 * 60_000,
          effective_available_at_ms: tHour - 9 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
      ]);

      // 1f. 宏观情绪指数
      await insertJsonRows('echelonfi.intel_macro_indices', [
        {
          index_name: testIndex,
          value_num: 42,
          classification: 'fear',
          published_at_ms: tHour - 6 * HOUR_MS,
          ingested_at_ms: tHour - 5 * HOUR_MS,
          effective_available_at_ms: tHour - 5 * HOUR_MS,
          is_backfilled: 1,
          source: 'pit_test',
        },
      ]);

      // ================== 阶段 2：在 asOfMs 采集干净基准快照 ==================
      const snapshotAll = async () => {
        const [fills, c15m, c1h, c4h, fHist, fAt, posSnap, missingSnap, intelAlt, intelMaj, macro, v1Features] =
          await Promise.all([
            pitSrc.whaleFills(testTrader, tHour - 24 * HOUR_MS, asOfMs),
            pitSrc.closedCandles(testCoin, '15m', 10, asOfMs),
            pitSrc.closedCandles(testCoin, '1h', 25, asOfMs),
            pitSrc.closedCandles(testCoin, '4h', 10, asOfMs),
            pitSrc.fundingHistory(testCoin, tHour - 24 * HOUR_MS, asOfMs),
            pitSrc.fundingAt(testCoin, asOfMs),
            pitSrc.positionSnapshotAt(testTrader, asOfMs),
            pitSrc.positionSnapshotAt(missingTrader, asOfMs),
            pitSrc.anonymizedIntelWindow(asOfMs, 6 * HOUR_MS, 'altcoin', testCoin),
            pitSrc.anonymizedIntelWindow(asOfMs, 6 * HOUR_MS, 'major', 'BTC'),
            pitSrc.macroIndexAt(testIndex, asOfMs),
            buildDecisionFeatures(pitSrc, {
              whale: testTrader,
              coin: testCoin,
              side: 'buy',
              action: 'open',
              whalePx: 112,
              whaleSz: 5,
              asOfMs,
            }),
          ]);
        const rts = reconstructRoundTrips(fills, { asOfMs, candlesByCoin: { [testCoin]: c1h } });
        return {
          fills,
          c15m,
          c1h,
          c4h,
          fHist,
          fAt,
          posSnap,
          missingSnap,
          intelAlt,
          intelMaj,
          macro,
          v1Features,
          rts,
        };
      };

      const baseline = await snapshotAll();

      // 验证基准语义正确性
      assert.equal(baseline.fills.length, 2, '应自动过滤 spot 成交，只留 2 笔 perp');
      assert.equal(baseline.c15m.length, 4);
      assert.equal(baseline.c1h.length, 25);
      assert.equal(baseline.c4h.length, 2);
      assert.equal(baseline.fHist.length, 2);
      assert.equal(baseline.fAt?.rate, 0.00015);
      assert.equal(baseline.posSnap?.effectiveAccountValue, 150000);
      assert.equal(baseline.missingSnap, null, '无历史快照必须诚实返回 null');
      assert.equal(baseline.macro?.valueNum, 42);
      assert.equal(baseline.rts.length, 1);
      assert.equal(baseline.rts[0]?.closed, true);

      // 校验 4 分支 impact_scope + 跨语种 event_dedup_bucket 去重
      const regBucket = baseline.intelAlt.find((b) => b.eventCategory === 'regulatory_enforcement');
      assert.equal(regBucket?.distinctEventCount, 1, '中英文同事件必须经 event_dedup_bucket 去重计为 1');
      assert.ok(
        baseline.intelAlt.some((b) => b.impactScope === 'altcoin_sector'),
        'altcoin 查询必须包含 altcoin_sector',
      );
      assert.ok(
        !baseline.intelAlt.some((b) => b.impactScope === 'major_only'),
        'altcoin 查询不得包含 major_only',
      );
      assert.ok(
        baseline.intelMaj.some((b) => b.impactScope === 'major_only'),
        'major 查询必须包含 major_only',
      );
      assert.ok(
        !baseline.intelMaj.some((b) => b.impactScope === 'altcoin_sector'),
        'major 查询不得包含 altcoin_sector',
      );

      // ================== 阶段 3：向 >= asOfMs 注入极端未来毒药 + 事后改稿 ==================
      // 3a. 恰好等于 asOfMs 与之后的极端亏损成交
      await insertJsonRows('echelonfi.hl_trader_fills', [
        {
          network: 'mainnet',
          trader_address: testTrader,
          tid: 999901,
          oid: 999901,
          coin: testCoin,
          market_type: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: 1,
          sz: 9999,
          notional_usd: 9999,
          start_position: 9999,
          closed_pnl: -999999,
          fee: 100,
          fee_token: 'USDC',
          crossed: 1,
          is_self_liquidation: 1,
          liquidated_user: testTrader,
          twap_id: null,
          hash: '0xpoison1',
          is_aggregated: 1,
          fill_time_ms: asOfMs, // 边界等于 asOfMs 必须不可见
          ingested_at_ms: asOfMs + 100,
          source: 'pit_test_poison',
        },
        {
          network: 'mainnet',
          trader_address: testTrader,
          tid: 999902,
          oid: 999902,
          coin: testCoin,
          market_type: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: 99999,
          sz: 100,
          notional_usd: 9999900,
          start_position: 100,
          closed_pnl: -888888,
          fee: 50,
          fee_token: 'USDC',
          crossed: 1,
          is_self_liquidation: 0,
          liquidated_user: '',
          twap_id: null,
          hash: '0xpoison2',
          is_aggregated: 1,
          fill_time_ms: asOfMs + 5000,
          ingested_at_ms: asOfMs + 5100,
          source: 'pit_test_poison',
        },
      ]);

      // 3b. 未收盘 K 线（is_closed=0）+ 跨越 asOfMs 才收盘的极端暴涨 K 线
      await insertJsonRows('echelonfi.hl_candles', [
        {
          network: 'mainnet',
          coin: testCoin,
          interval: '1h',
          open_time_ms: tHour,
          close_time_ms: tHour + HOUR_MS, // > asOfMs
          open: 112,
          high: 99999,
          low: 1,
          close: 99999,
          volume: 999999,
          quote_volume: 99999999,
          trade_count: 9999,
          is_closed: 1,
          ingested_at_ms: tHour + HOUR_MS + 1000,
          source: 'pit_test_poison',
        },
        {
          network: 'mainnet',
          coin: testCoin,
          interval: '15m',
          open_time_ms: asOfMs,
          close_time_ms: asOfMs + 15 * 60_000,
          open: 104,
          high: 9999,
          low: 1,
          close: 9999,
          volume: 9999,
          quote_volume: 999999,
          trade_count: 999,
          is_closed: 1,
          ingested_at_ms: asOfMs + 15 * 60_000 + 1000,
          source: 'pit_test_poison',
        },
        {
          // 即便 close_time_ms <= asOfMs，只要 is_closed = 0 也必须被过滤
          network: 'mainnet',
          coin: testCoin,
          interval: '15m',
          open_time_ms: asOfMs - 15 * 60_000,
          close_time_ms: asOfMs - 1,
          open: 103,
          high: 8888,
          low: 1,
          close: 8888,
          volume: 888,
          quote_volume: 88888,
          trade_count: 88,
          is_closed: 0,
          ingested_at_ms: asOfMs,
          source: 'pit_test_poison',
        },
      ]);

      // 3c. 未来极端资金费
      await insertJsonRows('echelonfi.hl_funding_rates', [
        {
          network: 'mainnet',
          coin: testCoin,
          funding_time_ms: asOfMs + 1,
          funding_rate: 0.09,
          premium: 0.09,
          ingested_at_ms: asOfMs + 100,
          source: 'pit_test_poison',
        },
      ]);

      // 3d. 未来爆仓级持仓快照
      await insertJsonRows('echelonfi.hl_trader_position_snapshots', [
        {
          network: 'mainnet',
          trader_address: testTrader,
          snapshot_time_ms: asOfMs + 1000,
          ingested_at_ms: asOfMs + 1100,
          account_abstraction: 'unifiedAccount',
          account_value: 100,
          spot_usdc_usd: 100,
          spot_usdc_hold_usd: 100,
          spot_usdc_available_usd: 0,
          effective_account_value: 100,
          total_ntl_pos: 1000000,
          total_raw_usd: 100,
          total_margin_used: 99,
          cross_maintenance_margin_used: 99,
          withdrawable: 0,
          total_unrealized_pnl: -99999,
          unrealized_pnl_ratio: -0.99,
          perp_unrealized_pnl_ratio: -0.99,
          perp_net_delta_ratio: 0,
          spot_non_usdc_ntl_usd: 0,
          spot_perp_hedge_ratio: 1,
          open_positions_count: 99,
          max_position_leverage: 50,
          positions_json: '[]',
          source: 'pit_test_poison',
        },
      ]);

      // 3e. 媒体毒药：① 同 item_id 事后改稿（把 severity 从 2 改成 4）；② published<=asOfMs 但 effective_available_at_ms>asOfMs；③ 未来黑天鹅新闻
      await insertJsonRows('echelonfi.intel_asset_category_events', [
        {
          item_id: itemEditable, // 与首版同 item_id，但 ingested_at_ms 更晚 -> 内层 LIMIT 1 BY item_id 必须锁定首版 severity=2！
          source: 'coindesk_rss',
          asset_symbol: 'MARKET',
          event_category: 'macro_rate_cpi',
          source_category: 'global_media',
          asset_class: 'market_wide',
          impact_scope: 'market_wide',
          severity_level: 4,
          sentiment_score: -1.0,
          event_dedup_bucket: `macro_rate_cpi:market_wide::${Math.floor((tHour - 15 * 60_000) / 1_800_000)}`,
          published_at_ms: tHour - 15 * 60_000,
          ingested_at_ms: asOfMs + 10 * 60_000,
          effective_available_at_ms: tHour - 14 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        {
          item_id: itemDelayed, // 发布在 asOfMs 前，但本地抓到时间在 asOfMs 之后 -> 必须不可见！
          source: 'coindesk_rss',
          asset_symbol: 'MARKET',
          event_category: 'exchange_or_protocol_hack',
          source_category: 'global_media',
          asset_class: 'market_wide',
          impact_scope: 'market_wide',
          severity_level: 4,
          sentiment_score: -1.0,
          event_dedup_bucket: `exchange_or_protocol_hack:market_wide::${Math.floor(asOfMs / 1_800_000)}`,
          published_at_ms: asOfMs - 2 * 60_000,
          ingested_at_ms: asOfMs + 3 * 60_000,
          effective_available_at_ms: asOfMs + 3 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        {
          item_id: itemFuture,
          source: 'binance_cms',
          asset_symbol: testCoin,
          event_category: 'stablecoin_depeg',
          source_category: 'exchange_announcement',
          asset_class: 'altcoin',
          impact_scope: 'market_wide',
          severity_level: 4,
          sentiment_score: -1.0,
          event_dedup_bucket: `stablecoin_depeg:market_wide::${Math.floor((asOfMs + 60_000) / 1_800_000)}`,
          published_at_ms: asOfMs + 60_000,
          ingested_at_ms: asOfMs + 60_000,
          effective_available_at_ms: asOfMs + 360_000,
          is_backfilled: 1,
          classifier_version: 'rule-v1',
        },
      ]);

      // 3f. 未来宏观指数（含 published <= asOfMs 但 +1h lag 后 effective_available_at_ms > asOfMs）
      await insertJsonRows('echelonfi.intel_macro_indices', [
        {
          index_name: testIndex,
          value_num: 1,
          classification: 'extreme_fear',
          published_at_ms: asOfMs - 10 * 60_000,
          ingested_at_ms: asOfMs - 10 * 60_000,
          effective_available_at_ms: asOfMs + 50 * 60_000, // +1h 传播滞后未到
          is_backfilled: 1,
          source: 'pit_test_poison',
        },
        {
          index_name: testIndex,
          value_num: 99,
          classification: 'extreme_greed',
          published_at_ms: asOfMs + HOUR_MS,
          ingested_at_ms: asOfMs + HOUR_MS,
          effective_available_at_ms: asOfMs + 2 * HOUR_MS,
          is_backfilled: 0,
          source: 'pit_test_poison',
        },
      ]);

      // ================== 阶段 4：重跑全量查询，断言 100% Bit-for-Bit 完全不变 ==================
      const afterPoison = await snapshotAll();
      assert.equal(
        JSON.stringify(afterPoison),
        JSON.stringify(baseline),
        '注入未来极端成交/K线/资金费/快照/延迟新闻/事后改稿/宏观指数后，asOfMs 点时结果必须逐字节完全不变！',
      );
      const macroBucket = afterPoison.intelAlt.find((b) => b.eventCategory === 'macro_rate_cpi');
      assert.equal(macroBucket?.maxSeverity, 2, '事后改稿 severity=4 不得覆盖不可变首版 severity=2');
    } finally {
      await cleanup();
      // 断言全部临时测试记录均已清理完毕（零残留）
      const checks = await Promise.all([
        adminExec(`SELECT count() AS c FROM echelonfi.hl_trader_fills WHERE trader_address = '${testTrader}' FORMAT JSONEachRow`),
        adminExec(`SELECT count() AS c FROM echelonfi.hl_candles WHERE coin = '${testCoin}' FORMAT JSONEachRow`),
        adminExec(`SELECT count() AS c FROM echelonfi.hl_funding_rates WHERE coin = '${testCoin}' FORMAT JSONEachRow`),
        adminExec(`SELECT count() AS c FROM echelonfi.hl_trader_position_snapshots WHERE trader_address = '${testTrader}' FORMAT JSONEachRow`),
        adminExec(`SELECT count() AS c FROM echelonfi.intel_asset_category_events WHERE startsWith(item_id, '${testItemPrefix}') FORMAT JSONEachRow`),
        adminExec(`SELECT count() AS c FROM echelonfi.intel_macro_indices WHERE index_name = '${testIndex}' FORMAT JSONEachRow`),
      ]);
      for (const raw of checks) {
        const cnt = Number((JSON.parse(raw.trim()) as { c: string | number }).c);
        assert.equal(cnt, 0, `临时测试数据清理后应为 0 行，实际 ${cnt}`);
      }
    }
  });

  it('真实本地 ClickHouse 混合大小写币名（kPEPE）回归验收：closedCandles / fundingAt / anonymizedIntelWindow 基础 assetTag 匹配', async () => {
    const nowRes = await adminExec('SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms FORMAT JSONEachRow');
    const serverNowMs = Number((JSON.parse(nowRes.trim()) as { now_ms: string | number }).now_ms);
    const pitSrc = createClickHousePitSource({
      url: chUrl,
      username: roUser,
      password: roPassword,
      network: 'mainnet',
    });

    // 1. 核验本地已同步的真实 kPEPE K 线与资金费率均可零前视查出（不再返回空）
    const hasKPepeCandlesRaw = await adminExec(
      "SELECT count() AS c FROM echelonfi.hl_candles WHERE coin = 'kPEPE' AND interval = '1h' FORMAT JSONEachRow",
    );
    const hasKPepeCandles = Number((JSON.parse(hasKPepeCandlesRaw.trim()) as { c: string | number }).c);
    if (hasKPepeCandles >= 5) {
      const bars = await pitSrc.closedCandles('kPEPE', '1h', 5, serverNowMs);
      assert.equal(bars.length, 5, '本地已同步 kPEPE 1h K 线应查出 5 根');
      assert.ok(bars.every((b) => b.closeMs <= serverNowMs && b.isClosed));
    }

    const hasKPepeFundingRaw = await adminExec(
      "SELECT count() AS c FROM echelonfi.hl_funding_rates WHERE coin = 'kPEPE' FORMAT JSONEachRow",
    );
    const hasKPepeFunding = Number((JSON.parse(hasKPepeFundingRaw.trim()) as { c: string | number }).c);
    if (hasKPepeFunding > 0) {
      const f = await pitSrc.fundingAt('kPEPE', serverNowMs);
      assert.ok(f !== null && f.timeMs <= serverNowMs, '本地已同步 kPEPE 资金费率不应返回 null');
    }

    // 2. 验证 anonymizedIntelWindow 走 intel_asset_category_events 传入 kPEPE / xyz:AMD 时能匹配基础大写 PEPE / AMD 及同批次展开行（测完清理）
    const tBase = Math.floor((serverNowMs - 72 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const asOfMs = tBase + 30 * 60_000;
    const itemPrefix = `pit_kpepe_tag_${tBase}_`;
    const cleanup = async () => {
      await adminExec(
        `ALTER TABLE echelonfi.intel_asset_category_events DELETE WHERE startsWith(item_id, '${itemPrefix}') SETTINGS mutations_sync = 1`,
      );
    };
    await cleanup();
    try {
      await insertJsonRows('echelonfi.intel_asset_category_events', [
        // 同 item_id 同时展开 MARKET + PEPE（检验 LIMIT 1 BY item_id 优先选具体资产行不漏检且不双倍计数）
        {
          item_id: `${itemPrefix}pepe`,
          source: 'coindesk_rss',
          asset_symbol: 'MARKET',
          event_category: 'market_structure_other',
          source_category: 'global_media',
          asset_class: 'altcoin',
          impact_scope: 'single_asset_isolated',
          severity_level: 3,
          sentiment_score: -0.4,
          event_dedup_bucket: `market_structure_other:single_asset_isolated:PEPE:${Math.floor(tBase / 1_800_000)}`,
          published_at_ms: tBase + 5 * 60_000,
          ingested_at_ms: tBase + 6 * 60_000,
          effective_available_at_ms: tBase + 6 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        {
          item_id: `${itemPrefix}pepe`,
          source: 'coindesk_rss',
          asset_symbol: 'PEPE',
          event_category: 'market_structure_other',
          source_category: 'global_media',
          asset_class: 'altcoin',
          impact_scope: 'single_asset_isolated',
          severity_level: 3,
          sentiment_score: -0.4,
          event_dedup_bucket: `market_structure_other:single_asset_isolated:PEPE:${Math.floor(tBase / 1_800_000)}`,
          published_at_ms: tBase + 5 * 60_000,
          ingested_at_ms: tBase + 6 * 60_000,
          effective_available_at_ms: tBase + 6 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
        {
          item_id: `${itemPrefix}amd`,
          source: 'coindesk_rss',
          asset_symbol: 'AMD',
          event_category: 'regulatory_enforcement',
          source_category: 'global_media',
          asset_class: 'HIP-3',
          impact_scope: 'single_asset_isolated',
          severity_level: 2,
          sentiment_score: -0.25,
          event_dedup_bucket: `regulatory_enforcement:single_asset_isolated:AMD:${Math.floor(tBase / 1_800_000)}`,
          published_at_ms: tBase + 5 * 60_000,
          ingested_at_ms: tBase + 6 * 60_000,
          effective_available_at_ms: tBase + 6 * 60_000,
          is_backfilled: 0,
          classifier_version: 'rule-v1',
        },
      ]);

      const kPepeIntel = await pitSrc.anonymizedIntelWindow(asOfMs, 2 * HOUR_MS, 'HIP-3', 'kPEPE');
      assert.ok(
        kPepeIntel.some((b) => b.impactScope === 'single_asset_isolated' && b.eventCategory === 'market_structure_other'),
        'kPEPE 必须命中 asset_symbol="PEPE" 的 single_asset_isolated 事件（即使同 item_id 同时展开 MARKET）',
      );
      const amdIntel = await pitSrc.anonymizedIntelWindow(asOfMs, 2 * HOUR_MS, 'HIP-3', 'xyz:AMD');
      assert.ok(
        amdIntel.some((b) => b.impactScope === 'single_asset_isolated' && b.eventCategory === 'regulatory_enforcement'),
        'xyz:AMD 必须命中 asset_symbol="AMD" 的 single_asset_isolated 事件',
      );
    } finally {
      await cleanup();
      const leftRaw = await adminExec(
        `SELECT count() AS c FROM echelonfi.intel_asset_category_events WHERE startsWith(item_id, '${itemPrefix}') FORMAT JSONEachRow`,
      );
      assert.equal(Number((JSON.parse(leftRaw.trim()) as { c: string | number }).c), 0);
    }
  });
});
