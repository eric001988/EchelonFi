// Package ai_research 是 L4 AI 研究中心独立有状态服务实现，仅对 L2 暴露 HMAC 内部 ConnectRPC。
package ai_research

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	// ServiceName 为 L4 AI 研究服务标准标识。
	ServiceName = "ai-research-service"

	// RequiredClickHouseUser 为 L4 研究服务默认且强制要求的只读 ClickHouse 账号。
	RequiredClickHouseUser = "echelon_research_ro"

	// DefaultInstanceIDPrefix 为实验轮次抢占租约实例前缀。
	DefaultInstanceIDPrefix = "ai-research"

	// DefaultLeaseSeconds 为实验轮次租约时长（秒）。
	DefaultLeaseSeconds int32 = 120

	// DefaultPollInterval 为后台轮询认领实验轮次周期。
	DefaultPollInterval = 5 * time.Second

	// DefaultClaimBatchSize 为单次轮询最多认领的实验轮次数量。
	DefaultClaimBatchSize int32 = 2

	// DefaultMaxReviewRevisions 为评审 Agent 打回 revise 后允许的最大重试轮次。
	DefaultMaxReviewRevisions = 2

	// DefaultMinScoreImprovement 为候选方案相对基准得分生成提案所需的最小提升阈值。
	DefaultMinScoreImprovement = 0.02

	// DefaultWebhookTimeout 为 CI Webhook 请求超时。
	DefaultWebhookTimeout = 10 * time.Second

	// DefaultWikiRoot 为默认 LLM Wiki 根目录相对路径。
	DefaultWikiRoot = "docs/llm-wiki"

	// DefaultPGMaxConns 为 ai-research-service 默认 PG 连接池上限。
	DefaultPGMaxConns int32 = 4

	// DefaultCHMaxOpenConns 为 ai-research-service 默认 CH 连接池上限。
	DefaultCHMaxOpenConns = 4

	// DefaultCHMaxIdleConns 为 ai-research-service 默认 CH 空闲连接上限。
	DefaultCHMaxIdleConns = 2
)

var (
	// ErrUnsafeClickHouseUser 表示配置的 ClickHouse 账号并非受限只读账号 echelon_research_ro。
	ErrUnsafeClickHouseUser = errors.New("unsafe clickhouse user for research service: must be echelon_research_ro")

	// ErrInvalidConfig 表示启动配置非法。
	ErrInvalidConfig = errors.New("invalid ai-research configuration")

	// ErrMissingHMACSecret 表示缺少内部 RPC HMAC 共享密钥。
	ErrMissingHMACSecret = errors.New("research internal hmac secret is required")
)

// Config 定义 ai-research-service 运行与安全边界配置。
type Config struct {
	InstanceID                string
	PGDSN                     string
	PGMaxConns                int32
	CHNativeAddr              string
	CHDatabase                string
	CHUser                    string
	CHPassword                string
	CHMaxOpenConns            int
	CHMaxIdleConns            int
	AllowCustomClickHouseUser bool
	NATSURL                   string
	HMACSecret                []byte
	CIWebhookURL              string
	CIWebhookSecret           []byte
	WebhookTimeout            time.Duration
	WikiRoot                  string
	PollInterval              time.Duration
	LeaseSeconds              int32
	ClaimBatchSize            int32
	MaxReviewRevisions        int
	MinScoreImprovement       float64
	EventSubjectRelease       string
	EventSubjectRollback      string
}

// DefaultConfig 返回带安全默认值的配置。
func DefaultConfig() Config {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "local"
	}
	return Config{
		InstanceID:           fmt.Sprintf("%s-%s-%d", DefaultInstanceIDPrefix, host, os.Getpid()),
		CHDatabase:           "echelonfi",
		CHUser:               RequiredClickHouseUser,
		CHMaxOpenConns:       DefaultCHMaxOpenConns,
		CHMaxIdleConns:       DefaultCHMaxIdleConns,
		PGMaxConns:           DefaultPGMaxConns,
		WebhookTimeout:       DefaultWebhookTimeout,
		WikiRoot:             DefaultWikiRoot,
		PollInterval:         DefaultPollInterval,
		LeaseSeconds:         DefaultLeaseSeconds,
		ClaimBatchSize:       DefaultClaimBatchSize,
		MaxReviewRevisions:   DefaultMaxReviewRevisions,
		MinScoreImprovement:  DefaultMinScoreImprovement,
		EventSubjectRelease:  "evt.research.proposal.releasing",
		EventSubjectRollback: "evt.research.proposal.rollback",
	}
}

// LoadConfigFromEnv 从环境变量加载配置，默认且强制使用 echelon_research_ro 连接 ClickHouse。
func LoadConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()

	if v := strings.TrimSpace(os.Getenv("RESEARCH_INSTANCE_ID")); v != "" {
		cfg.InstanceID = v
	}
	if v := strings.TrimSpace(os.Getenv("PG_DSN")); v != "" {
		cfg.PGDSN = v
	}
	if v, ok := os.LookupEnv("CH_NATIVE_ADDR"); ok && strings.TrimSpace(v) != "" {
		cfg.CHNativeAddr = strings.TrimSpace(v)
	}
	if v := strings.TrimSpace(os.Getenv("CH_DATABASE")); v != "" {
		cfg.CHDatabase = v
	}
	// 研究服务默认使用只读账号 echelon_research_ro；若显式传入 CH_USER 或 RESEARCH_CH_USER 则原样保留并强检。
	if v, ok := os.LookupEnv("RESEARCH_CH_USER"); ok {
		cfg.CHUser = strings.TrimSpace(v)
	} else if v, ok := os.LookupEnv("CH_USER"); ok {
		cfg.CHUser = strings.TrimSpace(v)
	}
	if v, ok := os.LookupEnv("RESEARCH_CH_PASSWORD"); ok {
		cfg.CHPassword = v
	} else {
		cfg.CHPassword = os.Getenv("CH_PASSWORD")
	}

	if v := strings.TrimSpace(os.Getenv("NATS_URL")); v != "" {
		cfg.NATSURL = v
	}
	if v := strings.TrimSpace(os.Getenv("RESEARCH_INTERNAL_HMAC_SECRET")); v != "" {
		cfg.HMACSecret = []byte(v)
	}
	if v := strings.TrimSpace(os.Getenv("RESEARCH_CI_WEBHOOK_URL")); v != "" {
		cfg.CIWebhookURL = v
	}
	if v := strings.TrimSpace(os.Getenv("RESEARCH_CI_WEBHOOK_SECRET")); v != "" {
		cfg.CIWebhookSecret = []byte(v)
	}
	if v := strings.TrimSpace(os.Getenv("RESEARCH_WIKI_ROOT")); v != "" {
		cfg.WikiRoot = v
	}

	if raw := strings.TrimSpace(os.Getenv("RESEARCH_POLL_INTERVAL")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("%w: invalid RESEARCH_POLL_INTERVAL %q", ErrInvalidConfig, raw)
		}
		cfg.PollInterval = d
	}
	if raw := strings.TrimSpace(os.Getenv("RESEARCH_WEBHOOK_TIMEOUT")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("%w: invalid RESEARCH_WEBHOOK_TIMEOUT %q", ErrInvalidConfig, raw)
		}
		cfg.WebhookTimeout = d
	}
	if raw := strings.TrimSpace(os.Getenv("RESEARCH_MIN_SCORE_IMPROVEMENT")); raw != "" {
		f, err := strconv.ParseFloat(raw, 64)
		if err != nil || f < 0 {
			return Config{}, fmt.Errorf("%w: invalid RESEARCH_MIN_SCORE_IMPROVEMENT %q", ErrInvalidConfig, raw)
		}
		cfg.MinScoreImprovement = f
	}
	if raw := strings.TrimSpace(os.Getenv("RESEARCH_MAX_REVIEW_REVISIONS")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			return Config{}, fmt.Errorf("%w: invalid RESEARCH_MAX_REVIEW_REVISIONS %q", ErrInvalidConfig, raw)
		}
		cfg.MaxReviewRevisions = n
	}

	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate 校验配置安全性与关键约束（重点强制校验 CH 只读账号为 echelon_research_ro）。
func (c Config) Validate() error {
	if err := ValidateClickHouseUser(c.CHUser, c.AllowCustomClickHouseUser); err != nil {
		return err
	}
	if strings.TrimSpace(c.CIWebhookURL) != "" {
		u, err := url.Parse(c.CIWebhookURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("%w: invalid CIWebhookURL %q", ErrInvalidConfig, c.CIWebhookURL)
		}
	}
	if strings.TrimSpace(c.WikiRoot) != "" {
		cleaned := filepath.Clean(c.WikiRoot)
		if cleaned == "." || cleaned == string(filepath.Separator) {
			return fmt.Errorf("%w: unsafe WikiRoot %q", ErrInvalidConfig, c.WikiRoot)
		}
	}
	if c.MaxReviewRevisions < 0 {
		return fmt.Errorf("%w: MaxReviewRevisions must be >= 0", ErrInvalidConfig)
	}
	if c.MinScoreImprovement < 0 {
		return fmt.Errorf("%w: MinScoreImprovement must be >= 0", ErrInvalidConfig)
	}
	return nil
}

// ValidateClickHouseUser 强制校验研究服务使用的 ClickHouse 账号。
// 若未显式开启 allowCustom，任何非 echelon_research_ro 的账号（含空串、default、admin、root）都会被拒绝。
func ValidateClickHouseUser(user string, allowCustom bool) error {
	trimmed := strings.TrimSpace(user)
	if allowCustom {
		if trimmed == "" {
			return fmt.Errorf("%w: empty username", ErrUnsafeClickHouseUser)
		}
		return nil
	}
	if trimmed != RequiredClickHouseUser {
		return fmt.Errorf("%w: got %q", ErrUnsafeClickHouseUser, trimmed)
	}
	return nil
}

func (c Config) withDefaults() Config {
	def := DefaultConfig()
	if strings.TrimSpace(c.InstanceID) == "" {
		c.InstanceID = def.InstanceID
	}
	if strings.TrimSpace(c.CHDatabase) == "" {
		c.CHDatabase = def.CHDatabase
	}
	if c.CHUser == "" && !c.AllowCustomClickHouseUser {
		c.CHUser = RequiredClickHouseUser
	}
	if c.CHMaxOpenConns <= 0 {
		c.CHMaxOpenConns = def.CHMaxOpenConns
	}
	if c.CHMaxIdleConns <= 0 {
		c.CHMaxIdleConns = def.CHMaxIdleConns
	}
	if c.PGMaxConns <= 0 {
		c.PGMaxConns = def.PGMaxConns
	}
	if c.WebhookTimeout <= 0 {
		c.WebhookTimeout = def.WebhookTimeout
	}
	if strings.TrimSpace(c.WikiRoot) == "" {
		c.WikiRoot = def.WikiRoot
	}
	if c.PollInterval <= 0 {
		c.PollInterval = def.PollInterval
	}
	if c.LeaseSeconds <= 0 {
		c.LeaseSeconds = def.LeaseSeconds
	}
	if c.ClaimBatchSize <= 0 {
		c.ClaimBatchSize = def.ClaimBatchSize
	}
	if c.EventSubjectRelease == "" {
		c.EventSubjectRelease = def.EventSubjectRelease
	}
	if c.EventSubjectRollback == "" {
		c.EventSubjectRollback = def.EventSubjectRollback
	}
	return c
}
