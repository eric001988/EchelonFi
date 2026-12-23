package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/admin"
	"echelonfi/gen/echelon/common"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/pkg/hlsdk"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
	"golang.org/x/crypto/sha3"
)

type builderFeeConfigJSON struct {
	Enabled           bool     `json:"enabled"`
	ActiveAddress     string   `json:"active_address"`
	PreviousAddresses []string `json:"previous_addresses"`
	FeeTenthsBps      uint32   `json:"fee_tenths_bps"`
	GraceDays         uint32   `json:"grace_days"`
}

type chainBuilderReconcileCache struct {
	loadedAt     time.Time
	claimed      string
	unclaimed    string
	builderTotal string
	accountValue string
	abstraction  string
	healthy      bool
	errMsg       string
}

var (
	bfReconcileMu    sync.Mutex
	bfReconcileCache = make(map[string]chainBuilderReconcileCache)

	natsJSZMu    sync.Mutex
	natsJSZAt    time.Time
	natsJSZItems []*admin.NatsStreamItem
)

func isBuilderFeeNamespace(ns string) bool {
	return strings.HasPrefix(strings.TrimSpace(ns), "engine.builder_fee.")
}

func networkStringFromProto(n common.NetworkMode) string {
	if n == common.NetworkMode_NETWORK_MODE_MAINNET {
		return "mainnet"
	}
	if n == common.NetworkMode_NETWORK_MODE_TESTNET {
		return "testnet"
	}
	return ""
}

// ValidateEthereumAddressEIP55 校验 EVM 地址格式、拦截零/销毁地址，并在混合大小写时核验 EIP-55 校验和。
func ValidateEthereumAddressEIP55(raw string) (string, error) {
	addr := strings.TrimSpace(raw)
	if len(addr) != 42 || !strings.HasPrefix(addr, "0x") {
		return "", fmt.Errorf("地址格式无效，须为 42 位 0x 开头十六进制地址")
	}
	body := addr[2:]
	if _, err := hex.DecodeString(body); err != nil {
		return "", fmt.Errorf("地址包含非十六进制字符")
	}
	lower := strings.ToLower(addr)
	if lower == "0x0000000000000000000000000000000000000000" || lower == "0x000000000000000000000000000000000000dead" {
		return "", fmt.Errorf("禁止将收款地址设置为零地址或销毁地址")
	}
	hasUpper := body != strings.ToLower(body)
	hasLower := body != strings.ToUpper(body)
	if hasUpper && hasLower {
		expected := toEIP55Checksum(lower)
		if addr != expected {
			return "", fmt.Errorf("EIP-55 校验和不匹配（期望 %s）", expected)
		}
		return addr, nil
	}
	return toEIP55Checksum(lower), nil
}

func toEIP55Checksum(lower string) string {
	hexBody := strings.ToLower(strings.TrimPrefix(lower, "0x"))
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write([]byte(hexBody))
	sum := hex.EncodeToString(h.Sum(nil))
	var b strings.Builder
	b.Grow(42)
	b.WriteString("0x")
	for i := range hexBody {
		ch := hexBody[i]
		if ch >= 'a' && ch <= 'f' && sum[i] >= '8' {
			ch -= 32
		}
		b.WriteByte(ch)
	}
	return b.String()
}

func verifyAdminPersonalSign(message, sigHex, expectedAddr string) error {
	clean := strings.TrimPrefix(strings.TrimSpace(sigHex), "0x")
	rawSig, err := hex.DecodeString(clean)
	if err != nil || len(rawSig) != 65 {
		return fmt.Errorf("签名格式无效（需 65 字节 hex）")
	}
	r, s, v := rawSig[:32], rawSig[32:64], rawSig[64]
	if v >= 27 {
		v -= 27
	}
	if v > 1 {
		return fmt.Errorf("签名恢复位 v 非法")
	}
	prefix := fmt.Sprintf("\x19Ethereum Signed Message:\n%d", len(message))
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write([]byte(prefix))
	_, _ = h.Write([]byte(message))
	digest := h.Sum(nil)

	compact := make([]byte, 65)
	compact[0] = 27 + v
	copy(compact[1:33], r)
	copy(compact[33:65], s)
	pubKey, _, err := ecdsa.RecoverCompact(compact, digest)
	if err != nil {
		return fmt.Errorf("签名恢复公钥失败: %w", err)
	}
	uncompressed := pubKey.SerializeUncompressed()
	addrHash := sha3.NewLegacyKeccak256()
	_, _ = addrHash.Write(uncompressed[1:])
	recovered := "0x" + hex.EncodeToString(addrHash.Sum(nil)[12:])
	if !strings.EqualFold(recovered, strings.TrimSpace(expectedAddr)) {
		return fmt.Errorf("签名地址 %s 与当前管理员钱包不匹配", recovered)
	}
	return nil
}

func fetchBuilderChainReconcile(ctx context.Context, execNet, builderAddr string) chainBuilderReconcileCache {
	addr := strings.ToLower(strings.TrimSpace(builderAddr))
	if addr == "" {
		return chainBuilderReconcileCache{}
	}
	key := execNet + "|" + addr
	bfReconcileMu.Lock()
	if c, ok := bfReconcileCache[key]; ok && time.Since(c.loadedAt) < 60*time.Second {
		bfReconcileMu.Unlock()
		return c
	}
	bfReconcileMu.Unlock()

	apiURL := hlsdk.MainnetAPIURL
	if execNet == "testnet" {
		apiURL = hlsdk.TestnetAPIURL
	}
	client := hlsdk.NewInfoClient(hlsdk.InfoConfig{
		APIURL:     apiURL,
		HTTPClient: &http.Client{Timeout: 2500 * time.Millisecond},
	})
	qCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()

	res := chainBuilderReconcileCache{loadedAt: time.Now()}
	var errs []string
	if ref, err := client.Referral(qCtx, addr); err == nil {
		res.claimed = ref.ClaimedRewards
		res.unclaimed = ref.UnclaimedRewards
		res.builderTotal = ref.BuilderRewards
	} else {
		errs = append(errs, "referral: "+err.Error())
	}
	if chState, err := client.ClearinghouseState(qCtx, addr, ""); err == nil {
		res.accountValue = chState.MarginSummary.AccountValue
		if av, pErr := decimal.NewFromString(strings.TrimSpace(chState.MarginSummary.AccountValue)); pErr == nil {
			res.healthy = av.GreaterThanOrEqual(decimal.NewFromInt(100))
		}
	} else {
		errs = append(errs, "clearinghouse: "+err.Error())
	}
	if abs, err := client.UserAbstraction(qCtx, addr); err == nil {
		res.abstraction = abs
		if abs != "" && abs != "default" {
			res.healthy = false
		}
	} else {
		errs = append(errs, "abstraction: "+err.Error())
	}
	res.errMsg = strings.Join(errs, "; ")

	bfReconcileMu.Lock()
	bfReconcileCache[key] = res
	bfReconcileMu.Unlock()
	return res
}

func (h *opsAdminHandler) buildNetworkBusinessSummary(ctx context.Context, net string, since time.Time) *admin.NetworkBusinessSummary {
	protoNet := parseNetworkMode(net)
	sum := &admin.NetworkBusinessSummary{
		ExecutionNetwork:          protoNet,
		TotalVolumeUsdc:           "0",
		TotalFeeUsdc:              "0",
		TotalBuilderFeeUsdc:       "0",
		ConfiguredMarginUsdc:      "0",
		ChainClaimedRewardsUsdc:   "0",
		ChainUnclaimedRewardsUsdc: "0",
		ChainBuilderRewardsUsdc:   "0",
		BuilderAccountValueUsdc:   "0",
	}
	if h.gw.deps.PG == nil {
		return sum
	}
	if rev, err := h.gw.deps.PG.GetBusinessRevenueByNetwork(ctx, net, since); err == nil {
		sum.ExecutionCount = uint64(max(rev.ExecutionCount, 0))
		sum.ExecutionsSyncReady = rev.ExecutionCount > 0
		sum.TotalVolumeUsdc = rev.TotalVolumeUsdc.StringFixed(2)
		sum.TotalFeeUsdc = rev.TotalFeeUsdc.StringFixed(6)
		sum.TotalBuilderFeeUsdc = rev.TotalBuilderFeeUsdc.StringFixed(6)
	}
	if sub, err := h.gw.deps.PG.GetActiveSubscriptionSummaryByNetwork(ctx, net); err == nil {
		sum.ActiveSubscriptions = uint64(max(sub.ActiveSubscriptions, 0))
		sum.UniqueActiveAccounts = uint64(max(sub.UniqueActiveAccounts, 0))
		sum.ConfiguredMarginUsdc = sub.ConfiguredMarginUsdc.StringFixed(2)
	}
	cfgRow, err := h.gw.deps.PG.GetActiveRuntimeConfig(ctx, "engine.builder_fee."+net)
	if err == nil {
		var parsed builderFeeConfigJSON
		_ = json.Unmarshal(cfgRow.ValueJSON, &parsed)
		var actMs int64
		if cfgRow.ActivatedAt != nil {
			actMs = cfgRow.ActivatedAt.UTC().UnixMilli()
		}
		sum.BuilderFeeConfig = &admin.BuilderFeeConfigItem{
			ExecutionNetwork:  protoNet,
			Enabled:           parsed.Enabled,
			ActiveAddress:     parsed.ActiveAddress,
			PreviousAddresses: parsed.PreviousAddresses,
			FeeTenthsBps:      parsed.FeeTenthsBps,
			GraceDays:         parsed.GraceDays,
			ConfigDigest:      cfgRow.ConfigDigest,
			UpdatedBy:         cfgRow.UpdatedBy,
			ActivatedAtMs:     actMs,
		}
		if strings.TrimSpace(parsed.ActiveAddress) != "" {
			rec := fetchBuilderChainReconcile(ctx, net, parsed.ActiveAddress)
			if rec.claimed != "" {
				sum.ChainClaimedRewardsUsdc = rec.claimed
			}
			if rec.unclaimed != "" {
				sum.ChainUnclaimedRewardsUsdc = rec.unclaimed
			}
			if rec.builderTotal != "" {
				sum.ChainBuilderRewardsUsdc = rec.builderTotal
			}
			if rec.accountValue != "" {
				sum.BuilderAccountValueUsdc = rec.accountValue
			}
			sum.BuilderAbstraction = rec.abstraction
			sum.BuilderAccountHealthy = rec.healthy
			sum.ReconcileError = rec.errMsg
			if cov, cErr := h.gw.deps.PG.GetBuilderApprovalCoverage(ctx, net, parsed.ActiveAddress); cErr == nil {
				sum.ApprovalApprovedCurrent = uint64(max(cov.ApprovedCurrent, 0))
				sum.ApprovalApprovedLegacy = uint64(max(cov.ApprovedLegacy, 0))
				sum.ApprovalUnapproved = uint64(max(cov.Unapproved, 0))
			}
		}
	}
	return sum
}

func (h *opsAdminHandler) GetBusinessOverview(ctx context.Context, req *connect.Request[admin.GetBusinessOverviewRequest]) (*connect.Response[admin.GetBusinessOverviewResponse], error) {
	since := time.Unix(0, 0).UTC()
	if hrs := req.Msg.GetWindowHours(); hrs > 0 {
		since = time.Now().UTC().Add(-time.Duration(hrs) * time.Hour)
	}
	return connect.NewResponse(&admin.GetBusinessOverviewResponse{
		Mainnet:      h.buildNetworkBusinessSummary(ctx, "mainnet", since),
		Testnet:      h.buildNetworkBusinessSummary(ctx, "testnet", since),
		ObservedAtMs: time.Now().UTC().UnixMilli(),
	}), nil
}

func (h *opsAdminHandler) UpdateBuilderFeeConfig(ctx context.Context, req *connect.Request[admin.UpdateBuilderFeeConfigRequest]) (*connect.Response[admin.UpdateBuilderFeeConfigResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	reqID := RequestIDFromContext(ctx)
	net := networkStringFromProto(req.Msg.GetExecutionNetwork())
	if net == "" {
		return nil, NewConnectError(connect.CodeInvalidArgument, "invalid_network", "请指定 mainnet 或 testnet", false, reqID)
	}
	ns := "engine.builder_fee." + net

	// 1. 强校验地址（启用时必填 + EIP-55 + 禁零地址/销毁地址）
	normAddr := ""
	if req.Msg.GetEnabled() || strings.TrimSpace(req.Msg.GetActiveAddress()) != "" {
		validated, vErr := ValidateEthereumAddressEIP55(req.Msg.GetActiveAddress())
		if vErr != nil {
			return nil, NewConnectError(connect.CodeInvalidArgument, "invalid_builder_address", vErr.Error(), false, reqID)
		}
		normAddr = validated
	}
	if req.Msg.GetEnabled() && normAddr == "" {
		return nil, NewConnectError(connect.CodeInvalidArgument, "missing_builder_address", "启用 Builder Fee 时必须填写有效的收款地址", false, reqID)
	}

	// 2. 禁止主网与测试网混用同一收款地址
	otherNet := "testnet"
	if net == "testnet" {
		otherNet = "mainnet"
	}
	if normAddr != "" {
		if otherRow, oErr := h.gw.deps.PG.GetActiveRuntimeConfig(ctx, "engine.builder_fee."+otherNet); oErr == nil {
			var otherCfg builderFeeConfigJSON
			if json.Unmarshal(otherRow.ValueJSON, &otherCfg) == nil && otherCfg.ActiveAddress != "" && strings.EqualFold(otherCfg.ActiveAddress, normAddr) {
				return nil, NewConnectError(connect.CodeInvalidArgument, "address_cross_network_reuse", fmt.Sprintf("禁止与 %s 使用同一收款地址", otherNet), false, reqID)
			}
		}
	}

	// 3. 校验签名消息绑定字段并恢复管理员主钱包地址
	signMsg := req.Msg.GetAdminSignMessage()
	if !strings.Contains(strings.ToLower(signMsg), strings.ToLower(net)) ||
		!strings.Contains(strings.ToLower(signMsg), strings.ToLower(normAddr)) ||
		!strings.Contains(signMsg, req.Msg.GetExpectedConfigDigest()) {
		return nil, NewConnectError(connect.CodeInvalidArgument, "sign_message_mismatch", "签名原文必须绑定目标网络、新地址与当前配置摘要", false, reqID)
	}
	if sErr := verifyAdminPersonalSign(signMsg, req.Msg.GetAdminSignature(), claims.WalletAddress); sErr != nil {
		return nil, NewConnectError(connect.CodePermissionDenied, "invalid_admin_signature", sErr.Error(), false, reqID)
	}

	// 4. 主网启用或变更地址时执行链上前置体检（>=100 USDC 且 default 抽象模式）
	if net == "mainnet" && req.Msg.GetEnabled() && normAddr != "" {
		rec := fetchBuilderChainReconcile(ctx, "mainnet", normAddr)
		if rec.errMsg != "" {
			return nil, NewConnectError(connect.CodeFailedPrecondition, "builder_chain_check_failed", "链上前置体检失败："+rec.errMsg, true, reqID)
		}
		if !rec.healthy {
			return nil, NewConnectError(connect.CodeFailedPrecondition, "builder_account_unhealthy", fmt.Sprintf("目标地址未满足 Hyperliquid Builder 要求（需永续权益 >=100 USDC 且账户抽象为 default；当前权益=%s, 模式=%s）", rec.accountValue, rec.abstraction), false, reqID)
		}
	}

	// 5. 同事务乐观锁更新 ops.runtime_configs + 投递 AUDIT_LOG（含 before/after 状态）
	var (
		beforeJSON   []byte
		afterJSON    []byte
		saved        pg.OpsRuntimeConfig
		newCfg       builderFeeConfigJSON
		auditEventID = uuid.NewString()
	)
	graceDays := req.Msg.GetGraceDays()
	if graceDays == 0 {
		graceDays = 60
	}

	err := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		cur, gErr := h.gw.deps.PG.GetActiveRuntimeConfig(txCtx, ns)
		if gErr != nil && !pg.IsNotFound(gErr) {
			return gErr
		}
		if gErr == nil {
			if cur.ConfigDigest != req.Msg.GetExpectedConfigDigest() {
				return ErrIdempotencyConflict
			}
			beforeJSON = cur.ValueJSON
			var curCfg builderFeeConfigJSON
			_ = json.Unmarshal(cur.ValueJSON, &curCfg)
			prev := make([]string, 0)
			if !req.Msg.GetForceRevokePrevious() {
				if curCfg.ActiveAddress != "" && !strings.EqualFold(curCfg.ActiveAddress, normAddr) {
					prev = append(prev, strings.ToLower(curCfg.ActiveAddress))
				}
				for _, p := range curCfg.PreviousAddresses {
					lp := strings.ToLower(strings.TrimSpace(p))
					if lp != "" && lp != strings.ToLower(normAddr) {
						prev = append(prev, lp)
					}
				}
			}
			newCfg = builderFeeConfigJSON{
				Enabled:           req.Msg.GetEnabled(),
				ActiveAddress:     strings.ToLower(normAddr),
				PreviousAddresses: prev,
				FeeTenthsBps:      req.Msg.GetFeeTenthsBps(),
				GraceDays:         graceDays,
			}
		} else {
			beforeJSON = []byte("{}")
			newCfg = builderFeeConfigJSON{
				Enabled:           req.Msg.GetEnabled(),
				ActiveAddress:     strings.ToLower(normAddr),
				PreviousAddresses: []string{},
				FeeTenthsBps:      req.Msg.GetFeeTenthsBps(),
				GraceDays:         graceDays,
			}
		}
		var mErr error
		afterJSON, mErr = json.Marshal(newCfg)
		if mErr != nil {
			return mErr
		}
		sum := sha256.Sum256(afterJSON)
		newDigest := hex.EncodeToString(sum[:])

		if rErr := h.gw.deps.PG.RetireActiveHotRuntimeConfig(txCtx, ns); rErr != nil {
			return rErr
		}
		ins, iErr := h.gw.deps.PG.InsertRuntimeConfig(txCtx, pg.InsertRuntimeConfigParams{
			Namespace:    ns,
			ConfigDigest: newDigest,
			ApplyMode:    "config_hot_reload",
			ValueJSON:    afterJSON,
			IsActive:     true,
			Status:       "active",
			Description:  fmt.Sprintf("%s Builder Fee 热配置", net),
			UpdatedBy:    claims.SubjectID,
			Reason:       req.Msg.GetReason(),
		})
		if iErr != nil {
			if pg.IsNotFound(iErr) {
				ins, iErr = h.gw.deps.PG.ActivateHotRuntimeConfig(txCtx, ns, newDigest)
			}
			if iErr != nil {
				return iErr
			}
		}
		saved = ins

		ctxJSON, _ := json.Marshal(map[string]any{
			"request_id":     reqID,
			"wallet_address": claims.WalletAddress,
			"reason":         req.Msg.GetReason(),
			"force_revoke":   req.Msg.GetForceRevokePrevious(),
		})
		auditPayload, _ := json.Marshal(map[string]any{
			"event_id":           auditEventID,
			"user_id":            claims.SubjectID,
			"network":            net,
			"operation_type":     "admin_update_builder_fee_config",
			"target_entity_type": "builder_fee_config",
			"target_entity_id":   ns,
			"before_state_json":  string(beforeJSON),
			"after_state_json":   string(afterJSON),
			"context_json":       string(ctxJSON),
			"actor_source":       "admin_gateway",
			"event_time_ms":      time.Now().UTC().UnixMilli(),
		})
		_, _ = h.gw.deps.PG.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
			EventID:           auditEventID,
			StreamName:        mq.StreamAuditLog,
			Subject:           "audit.admin.builder_fee_update",
			ContractDigest:    DefaultContractDigest,
			SchemaFingerprint: DefaultContractDigest,
			ContentType:       "application/json",
			HeadersJSON:       []byte("{}"),
			PayloadPB:         auditPayload,
		})
		return nil
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}

	// 清理缓存并触发 P0 安全变更告警
	bfReconcileMu.Lock()
	delete(bfReconcileCache, net+"|"+strings.ToLower(normAddr))
	bfReconcileMu.Unlock()

	alertFired := false
	if h.gw.deps.Alerter != nil {
		sent, _, _ := h.gw.deps.Alerter.Fire(ctx, AlertPayload{
			DedupKey:      "builder_fee_change:" + net + ":" + saved.ConfigDigest[:12],
			Severity:      "P0",
			SourceService: "gateway",
			Category:      "security_config_change",
			Title:         fmt.Sprintf("[%s] Builder Fee 收款配置变更", strings.ToUpper(net)),
			Summary:       fmt.Sprintf("操作人 %s 已更新 %s 为 %s（费率 %.3f%%），原因：%s", claims.WalletAddress, ns, newCfg.ActiveAddress, float64(newCfg.FeeTenthsBps)/1000.0, req.Msg.GetReason()),
		})
		alertFired = sent
	}

	return connect.NewResponse(&admin.UpdateBuilderFeeConfigResponse{
		Config: &admin.BuilderFeeConfigItem{
			ExecutionNetwork:  req.Msg.GetExecutionNetwork(),
			Enabled:           newCfg.Enabled,
			ActiveAddress:     newCfg.ActiveAddress,
			PreviousAddresses: newCfg.PreviousAddresses,
			FeeTenthsBps:      newCfg.FeeTenthsBps,
			GraceDays:         newCfg.GraceDays,
			ConfigDigest:      saved.ConfigDigest,
			UpdatedBy:         saved.UpdatedBy,
			ActivatedAtMs:     time.Now().UTC().UnixMilli(),
		},
		AuditEventId: auditEventID,
		AlertFired:   alertFired,
		UpdatedAtMs:  time.Now().UTC().UnixMilli(),
	}), nil
}

func fetchNatsStreamsCached(ctx context.Context) []*admin.NatsStreamItem {
	natsJSZMu.Lock()
	if !natsJSZAt.IsZero() && time.Since(natsJSZAt) < 2*time.Second {
		cp := append([]*admin.NatsStreamItem(nil), natsJSZItems...)
		natsJSZMu.Unlock()
		return cp
	}
	natsJSZMu.Unlock()

	monURL := strings.TrimSpace(os.Getenv("NATS_MONITOR_URL"))
	if monURL == "" {
		monURL = "http://127.0.0.1:28222"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, monURL+"/jsz?streams=true&consumers=true", nil)
	if err != nil {
		return nil
	}
	resp, err := (&http.Client{Timeout: 1500 * time.Millisecond}).Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var parsed struct {
		AccountDetails []struct {
			StreamDetail []struct {
				Name  string `json:"name"`
				State struct {
					Messages uint64 `json:"messages"`
					Bytes    uint64 `json:"bytes"`
				} `json:"state"`
				ConsumerDetail []struct {
					Name           string `json:"name"`
					NumPending     uint64 `json:"num_pending"`
					NumAckPending  uint64 `json:"num_ack_pending"`
					NumRedelivered uint64 `json:"num_redelivered"`
					NumWaiting     uint64 `json:"num_waiting"`
				} `json:"consumer_detail"`
			} `json:"stream_detail"`
		} `json:"account_details"`
	}
	if json.NewDecoder(resp.Body).Decode(&parsed) != nil {
		return nil
	}
	var out []*admin.NatsStreamItem
	for _, acc := range parsed.AccountDetails {
		for _, sd := range acc.StreamDetail {
			item := &admin.NatsStreamItem{
				Name:     sd.Name,
				Messages: sd.State.Messages,
				Bytes:    sd.State.Bytes,
			}
			for _, cd := range sd.ConsumerDetail {
				item.Consumers = append(item.Consumers, &admin.NatsConsumerItem{
					Name:           cd.Name,
					NumPending:     cd.NumPending,
					NumAckPending:  cd.NumAckPending,
					NumRedelivered: cd.NumRedelivered,
					NumWaiting:     cd.NumWaiting,
					IsOrphan:       cd.NumWaiting == 0 && cd.NumPending > 0,
				})
			}
			out = append(out, item)
		}
	}
	natsJSZMu.Lock()
	natsJSZItems = append([]*admin.NatsStreamItem(nil), out...)
	natsJSZAt = time.Now()
	natsJSZMu.Unlock()
	return out
}

func (h *opsAdminHandler) GetRuntimeActivity(ctx context.Context, _ *connect.Request[admin.GetRuntimeActivityRequest]) (*connect.Response[admin.GetRuntimeActivityResponse], error) {
	nowMs := time.Now().UTC().UnixMilli()
	resp := &admin.GetRuntimeActivityResponse{
		NatsStreams:  fetchNatsStreamsCached(ctx),
		ObservedAtMs: nowMs,
	}

	if h.gw.deps.Valkey != nil {
		if hbs, err := h.gw.deps.Valkey.ListTaskHeartbeats(ctx); err == nil {
			for _, hb := range hbs {
				item := &admin.LiveTaskItem{
					Service:             hb.Service,
					TaskKey:             hb.TaskKey,
					State:               hb.State,
					CurrentBatch:        hb.CurrentBatch,
					ProgressDone:        hb.ProgressDone,
					RatePerMin:          hb.RatePerMin,
					Backlog:             hb.Backlog,
					LastHeartbeatMs:     hb.LastHeartbeatMs,
					LastSuccessMs:       hb.LastSuccessMs,
					LastError:           hb.LastError,
					RetryBackoffUntilMs: hb.RetryBackoffUntilMs,
				}
				if hb.ProgressTotal != nil {
					item.ProgressTotal = *hb.ProgressTotal
					item.HasTotal = true
				}
				resp.LiveTasks = append(resp.LiveTasks, item)
			}
		}
	}

	if h.gw.deps.PG != nil {
		// 1. Outbox 汇总
		if ob, err := h.gw.deps.PG.GetOutboxStatusSummary(ctx); err == nil {
			resp.OutboxSummary = &admin.OutboxSummaryItem{
				PendingCount:     uint64(max(ob.PendingCount, 0)),
				SendingCount:     uint64(max(ob.SendingCount, 0)),
				DeadCount:        uint64(max(ob.DeadCount, 0)),
				OldestPendingSec: max(ob.OldestPendingSec, 0),
			}
		}
		// 2. 回测队列进度
		if jobs, err := h.gw.deps.PG.ListRecentBacktestJobsAdmin(ctx, 15); err == nil {
			for _, j := range jobs {
				var est uint64
				if j.TotalEventsEst != nil && *j.TotalEventsEst > 0 {
					est = uint64(*j.TotalEventsEst)
				}
				resp.BacktestJobs = append(resp.BacktestJobs, &admin.BacktestJobProgressItem{
					JobId:           j.ID,
					Name:            j.Name,
					Network:         j.Network,
					Status:          j.Status,
					ProgressPct:     j.ProgressPct.StringFixed(1),
					ProcessedEvents: uint64(max(j.ProcessedEvents, 0)),
					TotalEventsEst:  est,
					OwnerInstanceId: j.OwnerInstanceID,
					ErrorMessage:    j.ErrorMessage,
					UpdatedAtMs:     j.UpdatedAt.UTC().UnixMilli(),
				})
			}
		}
		// 3. 真实聚合 9 条采集管线进度（即使 worker 尚未写 pipeline_progress 也能立即得出真实分母/分子）
		activeCoins, _ := h.gw.deps.PG.CountActiveUniverseCoins(ctx, "mainnet")
		wmList, _ := h.gw.deps.PG.GetSyncWatermarkAggregates(ctx, "mainnet")
		wmMap := make(map[string]pg.SyncWatermarkAggregate, len(wmList))
		for _, w := range wmList {
			wmMap[w.TaskType] = w
		}
		intelAgg, _ := h.gw.deps.PG.GetIntelSourceAggregates(ctx)
		funnel, _ := h.gw.deps.PG.GetRadarFunnelStats(ctx, "mainnet")

		var totalCands int64
		for _, v := range funnel.BackfillCounts {
			totalCands += v
		}
		l2Done := funnel.BackfillCounts["l2_pruned"] + funnel.BackfillCounts["l2_passed"] + funnel.BackfillCounts["backfilled"]
		traderTarget := funnel.WhitelistedTotal + funnel.BackfillCounts["l2_passed"] + funnel.BackfillCounts["backfilled"]

		addWM := func(key, label, svc, taskType, unit string, denom int64, hasDenom bool) {
			w := wmMap[taskType]
			status := "idle"
			if w.BackoffCount > 0 {
				status = "throttled"
			} else if w.FailedCount > 0 {
				status = "degraded"
			} else if w.OkCount > 0 {
				status = "running"
			}
			var updMs int64
			if w.LastUpdatedAt != nil {
				updMs = w.LastUpdatedAt.UTC().UnixMilli()
			}
			completed := w.OkCount
			if !hasDenom {
				completed = w.TotalRecords
			}
			resp.Pipelines = append(resp.Pipelines, &admin.PipelineProgressItem{
				PipelineKey:    key,
				Label:          label,
				ServiceName:    svc,
				Network:        "mainnet",
				Status:         status,
				Unit:           unit,
				Completed:      uint64(max(completed, 0)),
				Denominator:    uint64(max(denom, 0)),
				HasDenominator: hasDenom && denom > 0,
				TruncatedCount: uint64(max(w.TruncatedCount, 0)),
				FailedCount:    uint64(max(w.FailedCount, 0)),
				LastError:      w.SampleError,
				UpdatedAtMs:    updMs,
				MetaJson:       fmt.Sprintf(`{"total_records":%d,"backoff_count":%d}`, w.TotalRecords, w.BackoffCount),
			})
		}

		addWM("hl_candles", "全量合约 K 线 (15m/1h/4h)", "trade-collector", "hl_candles", "pair", activeCoins*3, activeCoins > 0)
		addWM("hl_funding", "全网资金费率同步", "trade-collector", "hl_funding", "币种", activeCoins, activeCoins > 0)
		addWM("hl_trades_slice", "全量成交切片 WS", "trade-collector", "hl_trades_slice", "条", 0, false)
		var l2Rate float64
		var l2Eta int64
		var l2HasEta bool
		l2Status := "idle"
		for _, lt := range resp.LiveTasks {
			svcMatch := lt.GetService() == "trade-collector"
			keyMatch := strings.Contains(strings.ToLower(lt.GetTaskKey()), "l2")
			if !svcMatch && !keyMatch {
				continue
			}
			st := strings.ToLower(lt.GetState())
			if st == "backoff" || st == "throttled" {
				l2Status = "throttled"
			} else if st == "error" || st == "degraded" {
				l2Status = "degraded"
			} else if st == "running" && l2Status == "idle" {
				l2Status = "running"
			}
			if lt.GetRatePerMin() > 0 && (keyMatch || l2Rate == 0) {
				l2Rate = lt.GetRatePerMin()
			}
		}
		if l2Status == "idle" && l2Done > 0 {
			l2Status = "running"
		}
		if l2Rate > 0 && totalCands > l2Done {
			l2Eta = int64(float64(totalCands-l2Done) * 60.0 / l2Rate)
			l2HasEta = true
		}
		resp.Pipelines = append(resp.Pipelines, &admin.PipelineProgressItem{
			PipelineKey:    "trader_l2_prefilter",
			Label:          "候选交易者 L2 预筛漏斗",
			ServiceName:    "trade-collector",
			Network:        "mainnet",
			Status:         l2Status,
			Unit:           "地址",
			Completed:      uint64(max(l2Done, 0)),
			Denominator:    uint64(max(totalCands, 0)),
			HasDenominator: totalCands > 0,
			RatePerMin:     l2Rate,
			EtaSeconds:     l2Eta,
			HasEta:         l2HasEta,
			UpdatedAtMs:    nowMs,
			MetaJson:       fmt.Sprintf(`{"remaining":%d}`, max(totalCands-l2Done, 0)),
		})
		addWM("hl_trader_fills", "交易者历史成交 Fills", "trade-collector", "hl_trader_fills", "地址", traderTarget, traderTarget > 0)
		addWM("hl_trader_funding", "交易者资金费收支", "trade-collector", "hl_trader_funding", "地址", traderTarget, traderTarget > 0)
		addWM("hl_trader_ledger", "交易者账本流水", "trade-collector", "hl_trader_ledger", "地址", traderTarget, traderTarget > 0)
		addWM("hl_position_snapshots", "交易者持仓快照", "trade-collector", "hl_position_snapshots", "地址", traderTarget, traderTarget > 0)

		intelStatus := "running"
		if intelAgg.FailedCount > 0 {
			intelStatus = "degraded"
		}
		var intelUpd int64
		if intelAgg.LastSuccessAt != nil {
			intelUpd = intelAgg.LastSuccessAt.UTC().UnixMilli()
		}
		resp.Pipelines = append(resp.Pipelines, &admin.PipelineProgressItem{
			PipelineKey:    "intel_sources",
			Label:          "多源市场情报抓取",
			ServiceName:    "intel-scraper",
			Network:        "mainnet",
			Status:         intelStatus,
			Unit:           "源",
			Completed:      uint64(max(intelAgg.HealthyCount, 0)),
			Denominator:    uint64(max(intelAgg.EnabledCount, 0)),
			HasDenominator: intelAgg.EnabledCount > 0,
			FailedCount:    uint64(max(intelAgg.FailedCount, 0)),
			LastError:      intelAgg.SampleError,
			UpdatedAtMs:    intelUpd,
			MetaJson:       fmt.Sprintf(`{"total_items":%d}`, intelAgg.TotalItems),
		})
	}
	return connect.NewResponse(resp), nil
}

func (h *radarAdminHandler) GetRadarFunnel(ctx context.Context, req *connect.Request[admin.GetRadarFunnelRequest]) (*connect.Response[admin.GetRadarFunnelResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	net := networkStringFromProto(req.Msg.GetSignalNetwork())
	if net == "" {
		net = "mainnet"
	}
	stats, err := h.gw.deps.PG.GetRadarFunnelStats(ctx, net)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	var total int64
	for _, c := range stats.BackfillCounts {
		total += c
	}
	sources := make([]*admin.RadarSourceCountItem, 0, len(stats.SourceCounts))
	for _, s := range stats.SourceCounts {
		sources = append(sources, &admin.RadarSourceCountItem{Source: s.Name, Count: uint64(max(s.Count, 0))})
	}
	rejects := make([]*admin.RadarRejectReasonItem, 0, len(stats.TopRejectReasons))
	for _, r := range stats.TopRejectReasons {
		rejects = append(rejects, &admin.RadarRejectReasonItem{Reason: r.Reason, Stage: r.Stage, Count: uint64(max(r.Count, 0))})
	}
	resp := &admin.GetRadarFunnelResponse{
		TotalCandidates:  uint64(max(total, 0)),
		Discovered:       uint64(max(stats.BackfillCounts["discovered"], 0)),
		L2Pruned:         uint64(max(stats.BackfillCounts["l2_pruned"], 0)),
		L2Passed:         uint64(max(stats.BackfillCounts["l2_passed"], 0)),
		Backfilled:       uint64(max(stats.BackfillCounts["backfilled"], 0)),
		PendingEval:      uint64(max(stats.PendingEval, 0)),
		L3Rejected:       uint64(max(stats.L3Rejected, 0)),
		L4_1HRejected:    uint64(max(stats.L41hRejected, 0)),
		L4_15MRejected:   uint64(max(stats.L415mRejected, 0)),
		WhitelistedTotal: uint64(max(stats.WhitelistedTotal, 0)),
		ForwardKoi:       uint64(max(stats.ForwardKoi, 0)),
		ReverseBeacon:    uint64(max(stats.ReverseBeacon, 0)),
		ForwardRetained:  uint64(max(stats.ForwardRetained, 0)),
		ReverseRetained:  uint64(max(stats.ReverseRetained, 0)),
		DemotedTotal:     uint64(max(stats.DemotedTotal, 0)),
		EliminatedTotal:  uint64(max(stats.EliminatedTotal, 0)),
		Sources:          sources,
		TopRejectReasons: rejects,
		RescoreState:     "idle",
		ObservedAtMs:     time.Now().UTC().UnixMilli(),
	}
	if h.gw.deps.Valkey != nil {
		if hbs, hbErr := h.gw.deps.Valkey.ListTaskHeartbeats(ctx); hbErr == nil {
			for _, hb := range hbs {
				if hb.Service == "radar-worker" {
					resp.RescoreState = hb.State
					resp.RescoreProgressDone = hb.ProgressDone
					if hb.ProgressTotal != nil {
						resp.RescoreProgressTotal = *hb.ProgressTotal
					}
					resp.RescoreRatePerMin = hb.RatePerMin
					break
				}
			}
		}
	}
	return connect.NewResponse(resp), nil
}

func (h *radarAdminHandler) ListRadarCandidates(ctx context.Context, req *connect.Request[admin.ListRadarCandidatesRequest]) (*connect.Response[admin.ListRadarCandidatesResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	net := networkStringFromProto(req.Msg.GetSignalNetwork())
	if net == "" {
		net = "mainnet"
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, total, err := h.gw.deps.PG.ListRadarCandidatesAdmin(
		ctx,
		net,
		strings.TrimSpace(req.Msg.GetBackfillStatusFilter()),
		strings.TrimSpace(req.Msg.GetAntiCheatStatusFilter()),
		strings.TrimSpace(req.Msg.GetSourceFilter()),
		strings.TrimSpace(req.Msg.GetAddressQuery()),
		limit,
		offset,
	)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.RadarCandidateAdminItem, 0, len(rows))
	for _, r := range rows {
		var reasons []string
		_ = json.Unmarshal(r.AntiCheatReasons, &reasons)
		primaryReason := ""
		if len(reasons) > 0 {
			primaryReason = reasons[0]
		}
		var copyScore float64
		if r.CopyabilityScore != nil {
			copyScore = *r.CopyabilityScore
		}
		var evalMs int64
		if r.LastEvaluatedAt != nil {
			evalMs = r.LastEvaluatedAt.UTC().UnixMilli()
		}
		items = append(items, &admin.RadarCandidateAdminItem{
			Network:             r.Network,
			Address:             r.Address,
			DiscoverySource:     r.DiscoverySource,
			BackfillStatus:      r.BackfillStatus,
			AntiCheatStatus:     r.AntiCheatStatus,
			PrimaryReason:       primaryReason,
			FillsCount_90D:      uint32(max(r.FillsCount90d, 0)),
			FillsTruncated:      r.FillsTruncated,
			PriorityScore:       r.PriorityScore,
			CopyabilityScore:    copyScore,
			StyleTag:            r.StyleTag,
			WhaleStatus:         r.WhaleStatus,
			FollowDirection:     r.FollowDirection,
			WhaleTier:           r.WhaleTier,
			MetricsSnapshotJson: string(r.MetricsSnapshot),
			LastEvaluatedAtMs:   evalMs,
			UpdatedAtMs:         r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListRadarCandidatesResponse{
		Candidates: items,
		Pagination: &common.PaginationMeta{
			NextCursor: nextCursor(offset, limit, len(items)),
			HasMore:    int64(offset)+int64(len(items)) < total,
			TotalCount: uint64(max(total, 0)),
		},
	}), nil
}

func (h *radarAdminHandler) ListRadarPoolEvents(ctx context.Context, req *connect.Request[admin.ListRadarPoolEventsRequest]) (*connect.Response[admin.ListRadarPoolEventsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	net := networkStringFromProto(req.Msg.GetSignalNetwork())
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, total, err := h.gw.deps.PG.ListRadarPoolEvents(
		ctx,
		net,
		strings.TrimSpace(req.Msg.GetEventTypeFilter()),
		strings.TrimSpace(req.Msg.GetAddressQuery()),
		limit,
		offset,
	)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.RadarPoolEventItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &admin.RadarPoolEventItem{
			EventId:        r.EventID,
			Network:        r.Network,
			Address:        r.Address,
			EventType:      r.EventType,
			FromStatus:     r.FromStatus,
			ToStatus:       r.ToStatus,
			FromDirection:  r.FromDirection,
			ToDirection:    r.ToDirection,
			Tier:           r.Tier,
			PrimaryReason:  r.PrimaryReason,
			KeyMetricsJson: string(r.KeyMetricsJSON),
			CreatedAtMs:    r.CreatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListRadarPoolEventsResponse{
		Events: items,
		Pagination: &common.PaginationMeta{
			NextCursor: nextCursor(offset, limit, len(items)),
			HasMore:    int64(offset)+int64(len(items)) < total,
			TotalCount: uint64(max(total, 0)),
		},
	}), nil
}

// StartBuilderFeeReconcileLoop 在网关后台每 5 分钟巡检 Builder 地址健康（<100 USDC 告警）并刷新授权覆盖率。
func (g *Gateway) StartBuilderFeeReconcileLoop(ctx context.Context) {
	if g == nil || g.deps.PG == nil {
		return
	}
	runOnce := func() {
		for _, net := range []string{"mainnet", "testnet"} {
			row, err := g.deps.PG.GetActiveRuntimeConfig(ctx, "engine.builder_fee."+net)
			if err != nil {
				continue
			}
			var cfg builderFeeConfigJSON
			if json.Unmarshal(row.ValueJSON, &cfg) != nil || !cfg.Enabled || strings.TrimSpace(cfg.ActiveAddress) == "" {
				continue
			}
			rec := fetchBuilderChainReconcile(ctx, net, cfg.ActiveAddress)
			if net == "mainnet" && rec.errMsg == "" && !rec.healthy && g.deps.Alerter != nil {
				_, _, _ = g.deps.Alerter.Fire(ctx, AlertPayload{
					DedupKey:      "builder_account_low_equity:" + net,
					Severity:      "P0",
					SourceService: "gateway",
					Category:      "builder_fee_health",
					Title:         "主网 Builder 收款账户健康异常",
					Summary:       fmt.Sprintf("地址 %s 权益=%s USDC, 抽象模式=%s（须 >=100 USDC 且 default）", cfg.ActiveAddress, rec.accountValue, rec.abstraction),
				})
			}
			accounts, err := g.deps.PG.ListActiveSubscriptionAccountsByNetwork(ctx, net)
			if err != nil || len(accounts) == 0 {
				continue
			}
			apiURL := hlsdk.MainnetAPIURL
			if net == "testnet" {
				apiURL = hlsdk.TestnetAPIURL
			}
			client := hlsdk.NewInfoClient(hlsdk.InfoConfig{
				APIURL:     apiURL,
				HTTPClient: &http.Client{Timeout: 2 * time.Second},
			})
			activeLower := strings.ToLower(strings.TrimSpace(cfg.ActiveAddress))
			for _, acct := range accounts {
				if ctx.Err() != nil {
					return
				}
				qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
				maxFee, qErr := client.MaxBuilderFee(qCtx, acct, activeLower)
				cancel()
				if qErr != nil {
					continue
				}
				status := "missing"
				if maxFee >= uint64(cfg.FeeTenthsBps) {
					status = "approved_current"
				} else if maxFee > 0 {
					status = "insufficient_rate"
				} else {
					for _, prev := range cfg.PreviousAddresses {
						lp := strings.ToLower(strings.TrimSpace(prev))
						if lp == "" {
							continue
						}
						pCtx, pCancel := context.WithTimeout(ctx, 2*time.Second)
						pFee, pErr := client.MaxBuilderFee(pCtx, acct, lp)
						pCancel()
						if pErr == nil && pFee >= uint64(cfg.FeeTenthsBps) {
							status = "approved_legacy"
							break
						}
					}
				}
				_ = g.deps.PG.UpsertUserBuilderApproval(ctx, net, acct, activeLower, int64(maxFee), int64(cfg.FeeTenthsBps), status)
			}
		}
	}
	go func() {
		runOnce()
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				runOnce()
			}
		}
	}()
}
