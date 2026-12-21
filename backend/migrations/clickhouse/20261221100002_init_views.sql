-- +goose NO TRANSACTION
-- +goose Up

-- ClickHouse 10 个核心视图：
--   1. echelonfi.v_intel_media_anonymized（DEFINER 脱敏物理隔离）
--   2~10. 9 个 LIMIT 1 BY 参数化分区裁剪去重视图（零裸全表扫）。

-- 1. DEFINER 脱敏物理隔离视图（仅暴露 17 个匿名结构化列）
--    echelon_research_ro 仅有权读 echelonfi.*，直查 echelonfi_raw.* 内核直接 ACCESS_DENIED
CREATE OR REPLACE VIEW echelonfi.v_intel_media_anonymized
DEFINER = default SQL SECURITY DEFINER AS
SELECT
    item_id,
    source,
    source_category,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    title_hash,
    event_dedup_bucket,
    event_category,
    impact_scope,
    primary_asset,
    asset_class,
    severity_level,
    sentiment_score,
    asset_tags,
    classifier_hash
FROM echelonfi_raw.intel_media_items;

-- 2. 切片参数化分区裁剪去重视图（强制传网络 + 时间窗 + 可选币种列表）
CREATE OR REPLACE VIEW echelonfi.v_market_trades_slice_dedup AS
SELECT *
FROM echelonfi.market_trades_slice
WHERE network = {network:String}
  AND fill_time_ms >= {from_ms:Int64}
  AND fill_time_ms <= {to_ms:Int64}
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, fill_time_ms, tid, ingested_at_ms DESC
LIMIT 1 BY network, coin, fill_time_ms, tid;

-- 3. 已收盘 K 线参数化裁剪去重视图（PIT 查法：close_time_ms <= cutoff_ms）
CREATE OR REPLACE VIEW echelonfi.v_candles_dedup AS
SELECT *
FROM echelonfi.candles
WHERE network = {network:String}
  AND interval = {interval:String}
  AND open_time_ms >= {from_ms:Int64}
  AND close_time_ms <= {to_ms:Int64}
  AND is_closed = 1
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, interval, close_time_ms, open_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, coin, interval, close_time_ms, open_time_ms;

-- 4. 资金费率参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_funding_rates_dedup AS
SELECT *
FROM echelonfi.funding_rates
WHERE network = {network:String}
  AND funding_time_ms >= {from_ms:Int64}
  AND funding_time_ms <= {to_ms:Int64}
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, funding_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, coin, funding_time_ms;

-- 5. 交易者成交参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_fills_dedup AS
SELECT *
FROM echelonfi.trader_fills
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND fill_time_ms >= {from_ms:Int64}
  AND fill_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, fill_time_ms, tid, coin, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, fill_time_ms, tid, coin;

-- 6. 交易者资金费参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_funding_payments_dedup AS
SELECT *
FROM echelonfi.trader_funding_payments
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND funding_time_ms >= {from_ms:Int64}
  AND funding_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, funding_time_ms, coin, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, funding_time_ms, coin;

-- 7. 交易者非资金费账本参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_ledger_updates_dedup AS
SELECT *
FROM echelonfi.trader_ledger_updates
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND event_time_ms >= {from_ms:Int64}
  AND event_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, event_time_ms, hash, delta_type, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, event_time_ms, hash, delta_type;

-- 8. 交易者持仓快照参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_position_snapshots_dedup AS
SELECT *
FROM echelonfi.trader_position_snapshots
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND snapshot_time_ms >= {from_ms:Int64}
  AND snapshot_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, snapshot_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, snapshot_time_ms;

-- 9. 宏观指数参数化裁剪去重视图（强制 PIT 双时间戳隔离）
CREATE OR REPLACE VIEW echelonfi.v_intel_macro_indices_pit AS
SELECT *
FROM echelonfi.intel_macro_indices
WHERE index_name = {index_name:String}
  AND published_at_ms >= {from_ms:Int64}
  AND published_at_ms <= {cutoff_ms:Int64}
  AND effective_available_at_ms <= {cutoff_ms:Int64}
ORDER BY index_name, published_at_ms, ingested_at_ms DESC
LIMIT 1 BY index_name, published_at_ms;

-- 10. 决策与归因合并参数化视图（子查询预裁剪 + LIMIT 1 BY）
CREATE OR REPLACE VIEW echelonfi.v_model_decision_dataset AS
SELECT
    d.*,
    coalesce(nullIf(o.attribution_status, ''), 'pending') AS attribution_status,
    coalesce(o.entry_ref_px, toDecimal128(0, 10)) AS entry_ref_px,
    o.fwd_ret_1h,
    o.fwd_ret_4h,
    o.fwd_ret_24h,
    o.mfe_24h,
    o.mae_24h,
    coalesce(o.roundtrip_id, '') AS roundtrip_id,
    o.roundtrip_hold_sec,
    o.realized_roundtrip_net_pnl_usdc,
    o.realized_roundtrip_r_multiple,
    o.blind_pnl_usdc,
    o.model_pnl_usdc,
    o.alpha_pnl_usdc,
    coalesce(nullIf(o.attribution_label, ''), 'pending') AS attribution_label,
    o.attributed_at_ms,
    coalesce(nullIf(o.updated_at_ms, 0), d.created_at_ms) AS outcome_updated_at_ms
FROM echelonfi.model_decisions AS d
LEFT JOIN (
    SELECT *
    FROM echelonfi.model_decision_outcomes
    WHERE mode = {mode:String}
      AND as_of_ms >= {from_ms:Int64}
      AND as_of_ms <= {to_ms:Int64}
      AND ({round_id:String} = '' OR experiment_round_id = {round_id:String})
    ORDER BY mode, experiment_round_id, as_of_ms, decision_id, updated_at_ms DESC
    LIMIT 1 BY mode, experiment_round_id, decision_id
) AS o
    ON d.mode = o.mode
   AND d.experiment_round_id = o.experiment_round_id
   AND d.decision_id = o.decision_id
WHERE d.mode = {mode:String}
  AND d.as_of_ms >= {from_ms:Int64}
  AND d.as_of_ms <= {to_ms:Int64}
  AND ({round_id:String} = '' OR d.experiment_round_id = {round_id:String});

-- +goose Down
DROP VIEW IF EXISTS echelonfi.v_model_decision_dataset;
DROP VIEW IF EXISTS echelonfi.v_intel_macro_indices_pit;
DROP VIEW IF EXISTS echelonfi.v_trader_position_snapshots_dedup;
DROP VIEW IF EXISTS echelonfi.v_trader_ledger_updates_dedup;
DROP VIEW IF EXISTS echelonfi.v_trader_funding_payments_dedup;
DROP VIEW IF EXISTS echelonfi.v_trader_fills_dedup;
DROP VIEW IF EXISTS echelonfi.v_funding_rates_dedup;
DROP VIEW IF EXISTS echelonfi.v_candles_dedup;
DROP VIEW IF EXISTS echelonfi.v_market_trades_slice_dedup;
DROP VIEW IF EXISTS echelonfi.v_intel_media_anonymized;
