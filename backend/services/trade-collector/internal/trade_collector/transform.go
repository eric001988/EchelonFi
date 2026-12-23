package trade_collector

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/shopspring/decimal"
)

const (
	// MarketTradesSliceTable 为 ClickHouse 全量成交切片表名（对齐 migrations/clickhouse DDL）。
	MarketTradesSliceTable = "echelonfi.market_trades_slice"
	// MarketCandlesTable 为 ClickHouse 多周期已收盘 K 线表名（对齐 migrations/clickhouse DDL）。
	MarketCandlesTable = "echelonfi.candles"
)

// MarketTradesSliceColumns 返回 market_trades_slice 的显式列名列表。
func MarketTradesSliceColumns() []string {
	return []string{
		"network",
		"coin",
		"tid",
		"side",
		"px",
		"sz",
		"notional_usd",
		"buyer",
		"seller",
		"taker_address",
		"maker_address",
		"hash",
		"fill_time_ms",
		"ingested_at_ms",
		"is_ws_snapshot",
		"source",
	}
}

// MarketCandlesColumns 返回 candles 的显式列名列表。
func MarketCandlesColumns() []string {
	return []string{
		"network",
		"coin",
		"interval",
		"open_time_ms",
		"close_time_ms",
		"open",
		"high",
		"low",
		"close",
		"volume",
		"quote_volume",
		"trade_count",
		"is_closed",
		"ingested_at_ms",
		"source",
	}
}

// MarketTrade 精确对应 ClickHouse echelonfi.market_trades_slice 16 列。
type MarketTrade struct {
	Network      string
	Coin         string // 保留 HL 原生大小写与 dex: 前缀
	TID          uint64
	Side         string // 'B' | 'A'
	Px           decimal.Decimal
	Sz           decimal.Decimal
	NotionalUSD  decimal.Decimal // 入口预计算 px * sz
	Buyer        string          // 小写 EVM 地址
	Seller       string          // 小写 EVM 地址
	TakerAddress string          // side='B' ? buyer : seller
	MakerAddress string          // side='B' ? seller : buyer
	Hash         string
	FillTimeMs   int64
	IngestedAtMs int64
	IsWSSnapshot uint8
	Source       string
}

// MarketCandle 精确对应 ClickHouse echelonfi.candles 15 列。
type MarketCandle struct {
	Network      string
	Coin         string
	Interval     string
	OpenTimeMs   int64
	CloseTimeMs  int64
	Open         decimal.Decimal
	High         decimal.Decimal
	Low          decimal.Decimal
	Close        decimal.Decimal
	Volume       decimal.Decimal
	QuoteVolume  decimal.Decimal
	TradeCount   uint32
	IsClosed     uint8
	IngestedAtMs int64
	Source       string
}

// UniverseCoin 对应 collector.slice_universe_coins 记录。
type UniverseCoin struct {
	Network         string
	Coin            string
	Tier            string
	AssetClass      string
	Dex             string
	MarketType      string
	IsActive        bool
	IsDelisted      bool
	DayNtlVlmUSD    decimal.Decimal
	OpenInterestUSD decimal.Decimal
	MaxLeverage     int32
	SzDecimals      int32
}

// RawWSTrade 描述 Hyperliquid WS trades 频道的单条成交 JSON。
type RawWSTrade struct {
	Coin  string    `json:"coin"`
	Side  string    `json:"side"`
	Px    string    `json:"px"`
	Sz    string    `json:"sz"`
	Time  int64     `json:"time"`
	Hash  string    `json:"hash"`
	TID   uint64    `json:"tid"`
	Users [2]string `json:"users"`
}

// ParseWSTrades 解析 HL WS trades data 数组并归一化为 MarketTrade 列表。
func ParseWSTrades(network string, data json.RawMessage, ingestedAtMs int64, isSnapshot bool) ([]MarketTrade, error) {
	var raws []RawWSTrade
	if err := json.Unmarshal(data, &raws); err != nil {
		return nil, fmt.Errorf("trade_collector: decode ws trades: %w", err)
	}
	out := make([]MarketTrade, 0, len(raws))
	var snap uint8
	if isSnapshot {
		snap = 1
	}
	for _, r := range raws {
		px, err := decimal.NewFromString(strings.TrimSpace(r.Px))
		if err != nil {
			return nil, fmt.Errorf("trade_collector: invalid trade px %q (tid=%d): %w", r.Px, r.TID, err)
		}
		sz, err := decimal.NewFromString(strings.TrimSpace(r.Sz))
		if err != nil {
			return nil, fmt.Errorf("trade_collector: invalid trade sz %q (tid=%d): %w", r.Sz, r.TID, err)
		}
		side := strings.ToUpper(strings.TrimSpace(r.Side))
		if side != "B" && side != "A" {
			return nil, fmt.Errorf("trade_collector: invalid trade side %q (tid=%d)", r.Side, r.TID)
		}
		buyer := strings.ToLower(strings.TrimSpace(r.Users[0]))
		seller := strings.ToLower(strings.TrimSpace(r.Users[1]))
		taker, maker := seller, buyer
		if side == "B" {
			taker, maker = buyer, seller
		}
		out = append(out, MarketTrade{
			Network:      network,
			Coin:         r.Coin,
			TID:          r.TID,
			Side:         side,
			Px:           px,
			Sz:           sz,
			NotionalUSD:  px.Mul(sz),
			Buyer:        buyer,
			Seller:       seller,
			TakerAddress: taker,
			MakerAddress: maker,
			Hash:         strings.TrimSpace(r.Hash),
			FillTimeMs:   r.Time,
			IngestedAtMs: ingestedAtMs,
			IsWSSnapshot: snap,
			Source:       "hl_official_ws",
		})
	}
	return out, nil
}

// IntervalDurationMs 返回支持的 K 线周期毫秒数。
func IntervalDurationMs(interval string) (int64, error) {
	switch strings.TrimSpace(interval) {
	case "1m":
		return 60 * 1000, nil
	case "5m":
		return 5 * 60 * 1000, nil
	case "15m":
		return 15 * 60 * 1000, nil
	case "1h":
		return 60 * 60 * 1000, nil
	case "4h":
		return 4 * 60 * 60 * 1000, nil
	case "1d":
		return 24 * 60 * 60 * 1000, nil
	default:
		return 0, fmt.Errorf("trade_collector: unsupported candle interval %q", interval)
	}
}

// FilterClosedCandles 仅保留已收盘 K 线（is_closed=1），防止未完结根污染回测与特征视图。
func FilterClosedCandles(candles []MarketCandle, nowMs int64) []MarketCandle {
	out := make([]MarketCandle, 0, len(candles))
	for _, c := range candles {
		if c.CloseTimeMs <= nowMs {
			c.IsClosed = 1
			out = append(out, c)
		}
	}
	return out
}
