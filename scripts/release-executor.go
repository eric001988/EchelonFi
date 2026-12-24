// release-executor.go 接收 ai-research-service 发出的 HMAC 签名发布/回滚 Webhook，
// 按服务维度加锁执行本地蓝/绿双进程无损滚动切换，支持单服务与多服务并行切换、
// 版本探活核验、失败自动回滚及 NotifyRolloutResult 回调。
package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	headerTimestamp = "X-Internal-Timestamp"
	headerSignature = "X-Internal-Signature"
)

type portPair struct {
	Blue  int
	Green int
}

var servicePorts = map[string]portPair{
	"whale-ingest":        {Blue: 4201, Green: 4301},
	"account-vault":       {Blue: 4202, Green: 4302},
	"radar-worker":        {Blue: 4203, Green: 4303},
	"intel-scraper":       {Blue: 4204, Green: 4304},
	"copy-engine":         {Blue: 4206, Green: 4306},
	"backtest-service":    {Blue: 4207, Green: 4307},
	"trade-collector":     {Blue: 4208, Green: 4308},
	"ai-research-service": {Blue: 4209, Green: 4309},
	"audit-logger":        {Blue: 4210, Green: 4310},
	"outbox-relay":        {Blue: 4211, Green: 4311},
	"decision-worker":     {Blue: 4212, Green: 4312},
}

type slotEntry struct {
	Service   string `json:"service"`
	Slot      string `json:"slot"`
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	Version   string `json:"version"`
	GitSHA    string `json:"git_sha"`
	HealthURL string `json:"health_url"`
	LogFile   string `json:"log_file,omitempty"`
	StartedAt int64  `json:"started_at_ms"`
}

type releaseWebhookPayload struct {
	EventType            string `json:"event_type"`
	ProposalID           string `json:"proposal_id"`
	RoundID              string `json:"round_id"`
	TargetService        string `json:"target_service"`
	ProposalType         string `json:"proposal_type"`
	TargetArtifactDigest string `json:"target_artifact_digest"`
	GitBranch            string `json:"git_branch"`
	TargetCommitSHA      string `json:"target_commit_sha"`
	PrevCommitSHA        string `json:"prev_commit_sha"`
	DeployedImageTag     string `json:"deployed_image_tag"`
	Actor                string `json:"actor"`
	Reason               string `json:"reason"`
	TriggeredAtMs        int64  `json:"triggered_at_ms"`
}

type executor struct {
	repoRoot     string
	slotsFile    string
	binDir       string
	logDir       string
	callbackURL  string
	hmacSecret   string
	graceSec     int
	readyTimeout time.Duration

	fileMu  sync.Mutex
	svcLock sync.Map // map[string]*sync.Mutex
}

func (e *executor) lockForService(service string) *sync.Mutex {
	m, _ := e.svcLock.LoadOrStore(service, &sync.Mutex{})
	return m.(*sync.Mutex)
}

func (e *executor) readSlots() (map[string]slotEntry, error) {
	e.fileMu.Lock()
	defer e.fileMu.Unlock()
	raw, err := os.ReadFile(e.slotsFile)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]slotEntry{}, nil
		}
		return nil, err
	}
	var slots map[string]slotEntry
	if err := json.Unmarshal(raw, &slots); err != nil {
		return nil, err
	}
	if slots == nil {
		slots = map[string]slotEntry{}
	}
	return slots, nil
}

func (e *executor) upsertSlot(entry slotEntry) error {
	e.fileMu.Lock()
	defer e.fileMu.Unlock()
	slots := map[string]slotEntry{}
	if raw, err := os.ReadFile(e.slotsFile); err == nil {
		_ = json.Unmarshal(raw, &slots)
	}
	slots[entry.Service] = entry
	if err := os.MkdirAll(filepath.Dir(e.slotsFile), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(slots, "", "  ")
	if err != nil {
		return err
	}
	tmp := e.slotsFile + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, e.slotsFile)
}

func verifyHMAC(r *http.Request, body []byte, secret string) bool {
	if secret == "" {
		return false
	}
	ts := strings.TrimSpace(r.Header.Get(headerTimestamp))
	sig := strings.TrimSpace(r.Header.Get(headerSignature))
	if ts == "" || sig == "" {
		return false
	}
	tsSec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return false
	}
	diff := time.Now().UTC().Unix() - tsSec
	if diff < -120 || diff > 120 {
		return false
	}
	path := r.URL.Path
	if path == "" {
		path = "/"
	}
	sum := sha256.Sum256(body)
	canonical := fmt.Sprintf("%d\n%s\n%s\n%s", tsSec, strings.ToUpper(r.Method), path, hex.EncodeToString(sum[:]))
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(canonical))
	expected := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(strings.ToLower(sig)), []byte(expected))
}

func (e *executor) handleWebhook(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "read body failed", http.StatusBadRequest)
		return
	}
	if !verifyHMAC(r, body, e.hmacSecret) {
		http.Error(w, "invalid hmac signature", http.StatusUnauthorized)
		return
	}
	var payload releaseWebhookPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		http.Error(w, "invalid json payload", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(payload.TargetService) == "" || strings.TrimSpace(payload.ProposalID) == "" {
		http.Error(w, "missing target_service or proposal_id", http.StatusBadRequest)
		return
	}
	if _, ok := servicePorts[payload.TargetService]; !ok {
		http.Error(w, "unsupported target_service: "+payload.TargetService, http.StatusBadRequest)
		return
	}

	log.Printf("[release-executor] accepted event=%s service=%s proposal=%s version=%s sha=%s",
		payload.EventType, payload.TargetService, payload.ProposalID, payload.DeployedImageTag, payload.TargetCommitSHA)

	go e.runRollout(payload)

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"accepted":    true,
		"proposal_id": payload.ProposalID,
		"service":     payload.TargetService,
	})
}

func (e *executor) runRollout(p releaseWebhookPayload) {
	mu := e.lockForService(p.TargetService)
	mu.Lock()
	defer mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	slots, err := e.readSlots()
	if err != nil {
		log.Printf("[release-executor] read slots error: %v", err)
		return
	}
	pair := servicePorts[p.TargetService]
	cur, hasCur := slots[p.TargetService]

	nextSlot := "blue"
	nextPort := pair.Blue
	oldPID := 0
	prevSHA := strings.TrimSpace(p.PrevCommitSHA)
	if hasCur {
		oldPID = cur.PID
		if prevSHA == "" {
			prevSHA = cur.GitSHA
		}
		if cur.Slot == "blue" {
			nextSlot = "green"
			nextPort = pair.Green
		} else {
			nextSlot = "blue"
			nextPort = pair.Blue
		}
	}

	targetVersion := strings.TrimSpace(p.DeployedImageTag)
	if targetVersion == "" {
		targetVersion = "dev"
	}
	targetSHA := strings.TrimSpace(p.TargetCommitSHA)
	if targetSHA == "" {
		targetSHA = "unknown"
	}

	binPath, err := e.resolveBinary(ctx, p.TargetService, targetVersion, targetSHA)
	if err != nil {
		log.Printf("[release-executor] build/resolve binary failed for %s (%s): %v", p.TargetService, targetVersion, err)
		e.callbackFallback(ctx, p, targetSHA, prevSHA, targetVersion, "rolled_back", err.Error())
		return
	}

	if err := os.MkdirAll(e.logDir, 0o755); err != nil {
		log.Printf("[release-executor] mkdir logDir failed: %v", err)
		return
	}
	logFile := filepath.Join(e.logDir, fmt.Sprintf("%s-%s-%s.log", p.TargetService, nextSlot, targetVersion))
	pidFile := filepath.Join(e.logDir, fmt.Sprintf("%s-%s.pid", p.TargetService, nextSlot))
	_ = os.Remove(pidFile)

	// exec 替换 sh，保证 newPID 就是微服务进程本身，SIGTERM 能精准触发优雅停机排空。
	// 同时注入 <SERVICE>_ADDR 与 LISTEN_ADDR，兼容 config.LoadServiceConfig 优先级。
	addrEnvKey := strings.ToUpper(strings.ReplaceAll(p.TargetService, "-", "_")) + "_ADDR"
	listenAddr := fmt.Sprintf("127.0.0.1:%d", nextPort)
	newCmd := fmt.Sprintf("%s=%s LISTEN_ADDR=%s exec %q >> %q 2>&1", addrEnvKey, listenAddr, listenAddr, binPath, logFile)
	readyURL := fmt.Sprintf("http://127.0.0.1:%d/readyz", nextPort)

	args := []string{
		"run", filepath.Join(e.repoRoot, "scripts", "deploy-rollout.go"),
		"-mode", "local-proc",
		"-service", p.TargetService,
		"-ready-url", readyURL,
		"-expected-version", targetVersion,
		"-pid-file", pidFile,
		"-grace", strconv.Itoa(e.graceSec),
		"-ready-timeout", e.readyTimeout.String(),
		"-old-pid", strconv.Itoa(oldPID),
		"-new-cmd", newCmd,
		"-callback-url", e.callbackURL,
		"-proposal-id", p.ProposalID,
		"-git-commit-sha", targetSHA,
		"-prev-commit-sha", prevSHA,
		"-image-tag", targetVersion,
	}

	log.Printf("[release-executor] rolling %s: slot %s(:%d, pid=%d) -> %s(:%d) version=%s sha=%s",
		p.TargetService, cur.Slot, cur.Port, oldPID, nextSlot, nextPort, targetVersion, targetSHA)

	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = e.repoRoot
	cmd.Env = os.Environ()
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	runErr := cmd.Run()
	if outBuf.Len() > 0 {
		log.Printf("[release-executor] deploy-rollout output (%s):\n%s", p.TargetService, strings.TrimSpace(outBuf.String()))
	}
	if runErr != nil {
		log.Printf("[release-executor] rollout FAILED for %s (%s): %v (old slot preserved)", p.TargetService, targetVersion, runErr)
		return
	}

	newPID := 0
	if rawPID, pErr := os.ReadFile(pidFile); pErr == nil {
		newPID, _ = strconv.Atoi(strings.TrimSpace(string(rawPID)))
	}
	entry := slotEntry{
		Service:   p.TargetService,
		Slot:      nextSlot,
		PID:       newPID,
		Port:      nextPort,
		Version:   targetVersion,
		GitSHA:    targetSHA,
		HealthURL: fmt.Sprintf("http://127.0.0.1:%d/health", nextPort),
		LogFile:   logFile,
		StartedAt: time.Now().UTC().UnixMilli(),
	}
	if err := e.upsertSlot(entry); err != nil {
		log.Printf("[release-executor] update slots file failed: %v", err)
		return
	}
	log.Printf("[release-executor] rollout SUCCESS: %s now live on %s(:%d, pid=%d, version=%s)",
		p.TargetService, nextSlot, nextPort, newPID, targetVersion)
}

func (e *executor) resolveBinary(ctx context.Context, service, version, gitSHA string) (string, error) {
	if e.binDir != "" {
		candidate := filepath.Join(e.binDir, fmt.Sprintf("%s-%s", service, version))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			log.Printf("[release-executor] using prebuilt artifact: %s", candidate)
			return candidate, nil
		}
	}
	if err := os.MkdirAll(e.binDir, 0o755); err != nil {
		return "", fmt.Errorf("mkdir binDir: %w", err)
	}
	outPath := filepath.Join(e.binDir, fmt.Sprintf("%s-%s", service, version))
	ldflags := fmt.Sprintf("-X echelonfi/internal/platform/buildinfo.Version=%s -X echelonfi/internal/platform/buildinfo.GitSHA=%s", version, gitSHA)
	cmd := exec.CommandContext(ctx, "go", "build", "-ldflags", ldflags, "-o", outPath, "./services/"+service+"/cmd")
	cmd.Dir = filepath.Join(e.repoRoot, "backend")
	cmd.Env = os.Environ()
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("go build %s: %w: %s", service, err, strings.TrimSpace(string(output)))
	}
	log.Printf("[release-executor] built artifact: %s", outPath)
	return outPath, nil
}

func (e *executor) callbackFallback(ctx context.Context, p releaseWebhookPayload, gitSHA, prevSHA, version, outcome, reason string) {
	if e.callbackURL == "" || e.hmacSecret == "" {
		return
	}
	body, err := json.Marshal(map[string]string{
		"proposalId":       p.ProposalID,
		"outcome":          outcome,
		"gitCommitSha":     gitSHA,
		"prevCommitSha":    prevSHA,
		"deployedImageTag": version,
		"rollbackReason":   reason,
	})
	if err != nil {
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.callbackURL, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	ts := time.Now().UTC().Unix()
	sum := sha256.Sum256(body)
	canonical := fmt.Sprintf("%d\nPOST\n%s\n%s", ts, req.URL.Path, hex.EncodeToString(sum[:]))
	mac := hmac.New(sha256.New, []byte(e.hmacSecret))
	_, _ = mac.Write([]byte(canonical))
	req.Header.Set(headerTimestamp, strconv.FormatInt(ts, 10))
	req.Header.Set(headerSignature, hex.EncodeToString(mac.Sum(nil)))
	client := &http.Client{Timeout: 10 * time.Second}
	if resp, dErr := client.Do(req); dErr == nil {
		_ = resp.Body.Close()
	}
}

func main() {
	var (
		addr         string
		repoRoot     string
		slotsFile    string
		binDir       string
		logDir       string
		callbackURL  string
		graceSec     int
		readyTimeout time.Duration
	)
	repoRoot, _ := os.Getwd()
	if repoRoot == "" {
		repoRoot = "."
	}
	homeDir, _ := os.UserHomeDir()
	defaultProcessDir := filepath.Join(repoRoot, ".tmp-logs")
	if strings.TrimSpace(homeDir) != "" {
		defaultProcessDir = filepath.Join(homeDir, ".codex", "process-records")
	}
	flag.StringVar(&addr, "addr", "127.0.0.1:4299", "监听地址")
	flag.StringVar(&repoRoot, "repo-root", repoRoot, "主仓库根目录")
	flag.StringVar(&slotsFile, "slots-file", filepath.Join(defaultProcessDir, "echelonfi-service-slots.json"), "蓝绿槽位状态文件")
	flag.StringVar(&binDir, "bin-dir", filepath.Join(defaultProcessDir, "echelonfi-bins"), "构建产物缓存目录")
	flag.StringVar(&logDir, "log-dir", filepath.Join(defaultProcessDir, "logs"), "微服务槽位日志目录")
	flag.StringVar(&callbackURL, "callback-url", "http://127.0.0.1:4209/echelon.internal.ResearchInternalService/NotifyRolloutResult", "ai-research-service NotifyRolloutResult 回调地址")
	flag.IntVar(&graceSec, "grace", 15, "旧进程排水宽限秒数")
	flag.DurationVar(&readyTimeout, "ready-timeout", 30*time.Second, "新进程就绪等待超时")
	flag.Parse()

	secret := strings.TrimSpace(os.Getenv("RESEARCH_INTERNAL_HMAC_SECRET"))
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("INTERNAL_HMAC_SECRET"))
	}
	if secret == "" {
		log.Fatal("[release-executor] RESEARCH_INTERNAL_HMAC_SECRET or INTERNAL_HMAC_SECRET is required")
	}
	ex := &executor{
		repoRoot:     repoRoot,
		slotsFile:    slotsFile,
		binDir:       binDir,
		logDir:       logDir,
		callbackURL:  callbackURL,
		hmacSecret:   secret,
		graceSec:     graceSec,
		readyTimeout: readyTimeout,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		slots, _ := ex.readSlots()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "slots": slots})
	})
	mux.HandleFunc("POST /webhook/release", ex.handleWebhook)

	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("[release-executor] listening on http://%s (slots=%s)", addr, slotsFile)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[release-executor] server failed: %v", err)
	}
}
