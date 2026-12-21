// Package mq 定义消息队列发布、Pull 消费与优雅排水接口。
package mq

import "context"

// Message 表示一条待确认的队列消息。
type Message interface {
	ID() string
	Subject() string
	Payload() []byte
	Ack(ctx context.Context) error
	Nak(ctx context.Context) error
	InProgress(ctx context.Context) error
}

// Publisher 定义幂等消息发布接口。
type Publisher interface {
	Publish(ctx context.Context, subject, msgID string, payload []byte) error
}

// PullConsumer 定义支持精确停拉与在途排水的 Pull 消费者接口。
type PullConsumer interface {
	Fetch(ctx context.Context, batch int) ([]Message, error)
	Drain(ctx context.Context) error
}
