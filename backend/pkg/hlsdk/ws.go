package hlsdk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	// DefaultWSPingInterval 为 Hyperliquid WS 默认心跳间隔（20s）。
	DefaultWSPingInterval = 20 * time.Second
	// DefaultWSReconnectBaseDelay 为断线重连初始退避间隔。
	DefaultWSReconnectBaseDelay = 500 * time.Millisecond
	// DefaultWSReconnectMaxDelay 为断线重连最大退避间隔。
	DefaultWSReconnectMaxDelay = 30 * time.Second
	// DefaultWSWriteTimeout 为单条订阅/心跳发送超时。
	DefaultWSWriteTimeout = 5 * time.Second
	// DefaultWSReadLimit 为单条 WS 消息最大字节限制（16MB）。
	DefaultWSReadLimit = 16 * 1024 * 1024
)

// Subscription 描述一条 Hyperliquid WebSocket 频道订阅。
type Subscription struct {
	Type     string `json:"type"`
	Coin     string `json:"coin,omitempty"`
	User     string `json:"user,omitempty"`
	Interval string `json:"interval,omitempty"`
	Dex      string `json:"dex,omitempty"`
}

// Key 返回订阅的规范化唯一键（用于去重与重连恢复）。
func (s Subscription) Key() string {
	return strings.ToLower(s.Type) + "|" + s.Coin + "|" + strings.ToLower(s.User) + "|" + s.Interval + "|" + s.Dex
}

// TradesSubscription 构造 trades 频道订阅。
func TradesSubscription(coin string) Subscription {
	return Subscription{Type: "trades", Coin: coin}
}

// UserFillsSubscription 构造 userFills 频道订阅。
func UserFillsSubscription(user string) Subscription {
	return Subscription{Type: "userFills", User: strings.ToLower(user)}
}

// AllMidsSubscription 构造 allMids 频道订阅。
func AllMidsSubscription(dex string) Subscription {
	return Subscription{Type: "allMids", Dex: dex}
}

// CandleSubscription 构造 candle 频道订阅。
func CandleSubscription(coin, interval string) Subscription {
	return Subscription{Type: "candle", Coin: coin, Interval: interval}
}

// WSMessage 表示从 Hyperliquid WS 收到的原始消息封包。
type WSMessage struct {
	Channel string          `json:"channel"`
	Data    json.RawMessage `json:"data"`
}

// WSConfig 描述 WebSocket 订阅客户端配置。
type WSConfig struct {
	URL                string
	PingInterval       time.Duration
	ReconnectBaseDelay time.Duration
	ReconnectMaxDelay  time.Duration
	WriteTimeout       time.Duration
	ReadLimit          int64
	OnMessage          func(msg WSMessage)
	OnDisconnect       func(err error)
	OnReconnect        func(attempt int)
}

// WSClient 为基于 github.com/coder/websocket 的 Hyperliquid 自动重连订阅客户端。
// 支持 20s 心跳、指数退避重连、断线/重连回调及重连后自动恢复全部订阅。
type WSClient struct {
	cfg WSConfig

	mu   sync.Mutex
	subs map[string]Subscription
	conn *websocket.Conn
}

// NewWSClient 创建 WSClient。
func NewWSClient(cfg WSConfig) *WSClient {
	if strings.TrimSpace(cfg.URL) == "" {
		cfg.URL = TestnetWSURL
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = DefaultWSPingInterval
	}
	if cfg.ReconnectBaseDelay <= 0 {
		cfg.ReconnectBaseDelay = DefaultWSReconnectBaseDelay
	}
	if cfg.ReconnectMaxDelay <= 0 {
		cfg.ReconnectMaxDelay = DefaultWSReconnectMaxDelay
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = DefaultWSWriteTimeout
	}
	if cfg.ReadLimit <= 0 {
		cfg.ReadLimit = DefaultWSReadLimit
	}
	return &WSClient{
		cfg:  cfg,
		subs: make(map[string]Subscription),
	}
}

// Subscribe 注册一条订阅；若当前已连接则立即发送订阅指令，重连后也会自动重放。
func (c *WSClient) Subscribe(ctx context.Context, sub Subscription) error {
	if strings.TrimSpace(sub.Type) == "" {
		return errors.New("hlsdk: subscription type cannot be empty")
	}
	key := sub.Key()
	c.mu.Lock()
	c.subs[key] = sub
	conn := c.conn
	c.mu.Unlock()

	if conn == nil {
		return nil
	}
	return c.writeJSON(ctx, conn, map[string]any{
		"method":       "subscribe",
		"subscription": sub,
	})
}

// Unsubscribe 移除一条订阅；若当前已连接则立即发送退订指令。
func (c *WSClient) Unsubscribe(ctx context.Context, sub Subscription) error {
	key := sub.Key()
	c.mu.Lock()
	delete(c.subs, key)
	conn := c.conn
	c.mu.Unlock()

	if conn == nil {
		return nil
	}
	return c.writeJSON(ctx, conn, map[string]any{
		"method":       "unsubscribe",
		"subscription": sub,
	})
}

// Run 阻塞运行连接、心跳与自动重连主循环，直到 ctx 取消。
func (c *WSClient) Run(ctx context.Context) error {
	backoff := c.cfg.ReconnectBaseDelay
	attempt := 0

	for {
		if ctx.Err() != nil {
			c.closeCurrentConn()
			return fmt.Errorf("hlsdk: ws stopped: %w", ctx.Err())
		}

		err := c.runSession(ctx, attempt)
		if ctx.Err() != nil {
			return fmt.Errorf("hlsdk: ws stopped: %w", ctx.Err())
		}

		if c.cfg.OnDisconnect != nil {
			c.cfg.OnDisconnect(err)
		}

		attempt++
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("hlsdk: ws stopped: %w", ctx.Err())
		case <-timer.C:
		}
		backoff = min(backoff*2, c.cfg.ReconnectMaxDelay)
	}
}

func (c *WSClient) runSession(ctx context.Context, attempt int) (retErr error) {
	conn, resp, err := websocket.Dial(ctx, c.cfg.URL, nil)
	if resp != nil && resp.Body != nil {
		if closeErr := resp.Body.Close(); closeErr != nil && err == nil {
			err = closeErr
		}
	}
	if err != nil {
		return fmt.Errorf("hlsdk: ws dial %s: %w", c.cfg.URL, err)
	}
	conn.SetReadLimit(c.cfg.ReadLimit)

	c.mu.Lock()
	c.conn = conn
	subsSnapshot := make([]Subscription, 0, len(c.subs))
	for _, s := range c.subs {
		subsSnapshot = append(subsSnapshot, s)
	}
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.mu.Unlock()
		if closeErr := conn.Close(websocket.StatusNormalClosure, "session ended"); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("hlsdk: close ws conn: %w", closeErr)
		}
	}()

	// 重连后自动恢复全部订阅。
	for _, sub := range subsSnapshot {
		if errSub := c.writeJSON(ctx, conn, map[string]any{
			"method":       "subscribe",
			"subscription": sub,
		}); errSub != nil {
			return fmt.Errorf("hlsdk: replay subscribe %s: %w", sub.Key(), errSub)
		}
	}

	if attempt > 0 && c.cfg.OnReconnect != nil {
		c.cfg.OnReconnect(attempt)
	}

	sessCtx, cancelSess := context.WithCancel(ctx)
	defer cancelSess()

	pingDone := make(chan struct{})
	go func() {
		defer close(pingDone)
		ticker := time.NewTicker(c.cfg.PingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessCtx.Done():
				return
			case <-ticker.C:
				if errPing := c.writeJSON(sessCtx, conn, map[string]string{"method": "ping"}); errPing != nil {
					cancelSess()
					return
				}
			}
		}
	}()

	var readErr error
	for {
		_, data, errRead := conn.Read(sessCtx)
		if errRead != nil {
			readErr = fmt.Errorf("hlsdk: ws read: %w", errRead)
			break
		}
		var msg WSMessage
		if errUnmarshal := json.Unmarshal(data, &msg); errUnmarshal != nil {
			continue
		}
		if msg.Channel == "pong" || msg.Channel == "subscriptionResponse" {
			continue
		}
		if c.cfg.OnMessage != nil {
			c.cfg.OnMessage(msg)
		}
	}

	cancelSess()
	<-pingDone
	return readErr
}

func (c *WSClient) writeJSON(ctx context.Context, conn *websocket.Conn, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("hlsdk: marshal ws payload: %w", err)
	}
	writeCtx, cancel := context.WithTimeout(ctx, c.cfg.WriteTimeout)
	defer cancel()
	if err := conn.Write(writeCtx, websocket.MessageText, b); err != nil {
		return fmt.Errorf("hlsdk: ws write: %w", err)
	}
	return nil
}

func (c *WSClient) closeCurrentConn() {
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.mu.Unlock()
	if conn != nil {
		if closeErr := conn.Close(websocket.StatusNormalClosure, "client closed"); closeErr != nil {
			_ = closeErr // 正常停机清理，忽略对端已关闭时的错误
		}
	}
}
