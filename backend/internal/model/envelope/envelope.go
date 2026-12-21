// Package envelope 定义零业务版本号的异步消息信封结构。
package envelope

// Envelope 承载消息身份、Schema 指纹、租约栅栏与载荷。
type Envelope struct {
	MessageID         string            `json:"message_id"`
	ContentType       string            `json:"content_type"`
	SchemaFingerprint string            `json:"schema_fingerprint"`
	FenceToken        int64             `json:"fence_token"`
	ProducedAtMs      int64             `json:"produced_at_ms"`
	ProducerBuildSHA  string            `json:"producer_build_sha"`
	Caps              map[string]string `json:"caps,omitempty"`
	Payload           []byte            `json:"payload"`
}
