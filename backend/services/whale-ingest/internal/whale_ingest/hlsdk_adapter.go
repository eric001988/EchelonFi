package whale_ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/hlsdk"
)

type wsUserFillsEnvelope struct {
	User       string           `json:"user"`
	IsSnapshot bool             `json:"isSnapshot"`
	Fills      []hlsdk.UserFill `json:"fills"`
}

// HLWSConnFactory 基于 pkg/hlsdk.WSClient 创建物理绑定 signal_network 的 WS 连接。
type HLWSConnFactory struct {
	wsURL string
}

// NewHLWSConnFactory 创建工厂；wsURL 为空时按 network 取官方默认地址。
func NewHLWSConnFactory(wsURL string) *HLWSConnFactory {
	return &HLWSConnFactory{wsURL: strings.TrimSpace(wsURL)}
}

// Create 建立一条独立 WS 连接并启动后台心跳重连循环。
func (f *HLWSConnFactory) Create(
	ctx context.Context,
	network Network,
	_ string,
	onFill func(whale string, fill hlsdk.UserFill, isSnapshot bool, subscribedAtMs int64),
	onReconnect func(whales []string),
) (WSConn, error) {
	url := f.wsURL
	if url == "" {
		hlNet := hlsdk.NetworkMainnet
		if network == NetworkTestnet {
			hlNet = hlsdk.NetworkTestnet
		}
		url = hlsdk.GetNetworkConfig(hlNet).WSURL
	}

	connCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	w := &hlWSConn{
		cancel: cancel,
		subAt:  make(map[string]int64),
	}
	client := hlsdk.NewWSClient(hlsdk.WSConfig{
		URL: url,
		OnMessage: func(msg hlsdk.WSMessage) {
			if msg.Channel != "userFills" || onFill == nil {
				return
			}
			var payload wsUserFillsEnvelope
			if err := json.Unmarshal(msg.Data, &payload); err != nil {
				return
			}
			user := strings.ToLower(strings.TrimSpace(payload.User))
			w.mu.Lock()
			subAt := w.subAt[user]
			w.mu.Unlock()
			for _, fill := range payload.Fills {
				onFill(user, fill, payload.IsSnapshot, subAt)
			}
		},
		OnReconnect: func(_ int) {
			if onReconnect == nil {
				return
			}
			w.mu.Lock()
			whales := make([]string, 0, len(w.subAt))
			for addr := range w.subAt {
				whales = append(whales, addr)
			}
			w.mu.Unlock()
			onReconnect(whales)
		},
	})
	w.client = client
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		if err := client.Run(connCtx); err != nil && connCtx.Err() == nil {
			slog.Default().Warn("whale_ingest ws loop exited", slog.String("error", err.Error()))
		}
	}()
	return w, nil
}

type hlWSConn struct {
	client *hlsdk.WSClient
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu    sync.Mutex
	subAt map[string]int64
}

func (c *hlWSConn) SubscribeUserFills(ctx context.Context, whaleAddress string) error {
	addr := strings.ToLower(strings.TrimSpace(whaleAddress))
	c.mu.Lock()
	c.subAt[addr] = time.Now().UnixMilli()
	c.mu.Unlock()
	if err := c.client.Subscribe(ctx, hlsdk.UserFillsSubscription(addr)); err != nil {
		c.mu.Lock()
		delete(c.subAt, addr)
		c.mu.Unlock()
		return fmt.Errorf("hlsdk subscribe userFills %s: %w", addr, err)
	}
	return nil
}

func (c *hlWSConn) UnsubscribeUserFills(ctx context.Context, whaleAddress string) error {
	addr := strings.ToLower(strings.TrimSpace(whaleAddress))
	if err := c.client.Unsubscribe(ctx, hlsdk.UserFillsSubscription(addr)); err != nil {
		return fmt.Errorf("hlsdk unsubscribe userFills %s: %w", addr, err)
	}
	c.mu.Lock()
	delete(c.subAt, addr)
	c.mu.Unlock()
	return nil
}

func (c *hlWSConn) Close(ctx context.Context) error {
	c.cancel()
	done := make(chan struct{})
	go func() {
		c.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("wait hlsdk userFills ws close: %w", ctx.Err())
	}
}

// HLBackfillFetcher 基于 pkg/hlsdk.InfoClient 执行分页 userFillsByTime 窄窗回补。
type HLBackfillFetcher struct {
	apiURL string
}

// NewHLBackfillFetcher 创建窄窗回补查询器。
func NewHLBackfillFetcher(apiURL string) *HLBackfillFetcher {
	return &HLBackfillFetcher{apiURL: strings.TrimSpace(apiURL)}
}

// FetchUserFills 调用 HL REST userFillsByTime 分页查询时间区间成交。
func (f *HLBackfillFetcher) FetchUserFills(ctx context.Context, network Network, whaleAddress string, startMs, endMs int64) ([]hlsdk.UserFill, error) {
	url := f.apiURL
	if url == "" {
		hlNet := hlsdk.NetworkMainnet
		if network == NetworkTestnet {
			hlNet = hlsdk.NetworkTestnet
		}
		url = hlsdk.GetNetworkConfig(hlNet).APIURL
	}
	info := hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: url})
	fills, err := info.UserFillsPaginated(ctx, hlsdk.PaginatedUserFillsParams{
		User:      whaleAddress,
		StartTime: startMs,
		EndTime:   endMs,
	})
	if err != nil {
		return nil, fmt.Errorf("hlsdk backfill userFills %s: %w", whaleAddress, err)
	}
	return fills, nil
}
