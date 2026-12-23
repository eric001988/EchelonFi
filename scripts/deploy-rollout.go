// deploy-rollout.go 实现 Docker Compose 双容器与本地双进程（local-proc）无损排水滚动编排器。
// 硬性安全边界：compose 模式仅允许操作独立项目 echelonfi-next，严禁触碰旧实例容器。
package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

const (
	allowedComposeProject = "echelonfi-next"
	modeCompose           = "compose"
	modeLocalProc         = "local-proc"
	headerTimestamp       = "X-Internal-Timestamp"
	headerSignature       = "X-Internal-Signature"
)

type rolloutConfig struct {
	Mode             string
	Project          string
	ComposeFile      string
	Service          string
	ReadyURL         string
	ExpectedVersion  string
	PIDFile          string
	GraceSec         int
	ReadyWait        time.Duration
	DryRun           bool
	OldPID           int
	NewCmd           string
	CallbackURL      string
	HMACSecretEnv    string
	ProposalID       string
	GitCommitSHA     string
	PrevCommitSHA    string
	DeployedImageTag string
}

type notifyRolloutRequest struct {
	ProposalID       string `json:"proposalId"`
	Outcome          string `json:"outcome"`
	GitCommitSHA     string `json:"gitCommitSha,omitempty"`
	PrevCommitSHA    string `json:"prevCommitSha,omitempty"`
	DeployedImageTag string `json:"deployedImageTag,omitempty"`
	RollbackReason   string `json:"rollbackReason,omitempty"`
}

func main() {
	var cfg rolloutConfig
	flag.StringVar(&cfg.Mode, "mode", modeCompose, "滚动编排模式：compose | local-proc")
	flag.StringVar(&cfg.Project, "project", allowedComposeProject, "Compose 项目名（仅允许 echelonfi-next）")
	flag.StringVar(&cfg.ComposeFile, "file", "infra/docker-compose.yml", "Compose 编排文件路径")
	flag.StringVar(&cfg.Service, "service", "", "待滚动升级的服务名")
	flag.StringVar(&cfg.ReadyURL, "ready-url", "", "新实例 /readyz 探活地址")
	flag.StringVar(&cfg.ExpectedVersion, "expected-version", "", "可选：校验新实例 /health 返回的 version 字段")
	flag.StringVar(&cfg.PIDFile, "pid-file", "", "可选：新实例就绪后将 PID 写入该文件")
	flag.IntVar(&cfg.GraceSec, "grace", 60, "旧实例 SIGTERM 排水宽限秒数")
	flag.DurationVar(&cfg.ReadyWait, "ready-timeout", 60*time.Second, "等待新实例就绪超时")
	flag.BoolVar(&cfg.DryRun, "dry-run", false, "仅打印滚动步骤，不执行真实动作")
	flag.IntVar(&cfg.OldPID, "old-pid", 0, "local-proc 模式旧进程 PID")
	flag.StringVar(&cfg.NewCmd, "new-cmd", "", "local-proc 模式启动新实例的命令")
	flag.StringVar(&cfg.CallbackURL, "callback-url", "", "NotifyRolloutResult HMAC 回调 URL")
	flag.StringVar(&cfg.HMACSecretEnv, "hmac-secret-env", "RESEARCH_INTERNAL_HMAC_SECRET", "HMAC 密钥环境变量名")
	flag.StringVar(&cfg.ProposalID, "proposal-id", "", "关联提案 ID（回调必填）")
	flag.StringVar(&cfg.GitCommitSHA, "git-commit-sha", "", "新构建 commit SHA")
	flag.StringVar(&cfg.PrevCommitSHA, "prev-commit-sha", "", "旧构建 commit SHA")
	flag.StringVar(&cfg.DeployedImageTag, "image-tag", "", "新部署镜像标签")
	flag.Parse()

	if err := validateConfig(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "invalid rollout config: %v\n", err)
		os.Exit(1)
	}
	if err := executeRollout(context.Background(), cfg); err != nil {
		fmt.Fprintf(os.Stderr, "rollout failed: %v\n", err)
		os.Exit(1)
	}
}

func validateConfig(cfg rolloutConfig) error {
	if cfg.Mode != modeCompose && cfg.Mode != modeLocalProc {
		return fmt.Errorf("不支持的 mode %q：仅允许 %s 或 %s", cfg.Mode, modeCompose, modeLocalProc)
	}
	if strings.TrimSpace(cfg.Service) == "" {
		return errors.New("必须指定 -service")
	}
	if strings.Contains(cfg.Service, "0.0.1") {
		return fmt.Errorf("拒绝操作受保护目标 %q", cfg.Service)
	}
	if cfg.Mode == modeCompose {
		if cfg.Project != allowedComposeProject {
			return fmt.Errorf("拒绝操作项目 %q：仅允许 %q", cfg.Project, allowedComposeProject)
		}
		if cfg.GraceSec < 10 {
			return fmt.Errorf("compose 模式 grace=%ds 过短，至少需要 10s", cfg.GraceSec)
		}
	} else {
		if cfg.GraceSec < 1 {
			return fmt.Errorf("local-proc 模式 grace=%ds 过短，至少需要 1s", cfg.GraceSec)
		}
		if !cfg.DryRun && strings.TrimSpace(cfg.NewCmd) == "" {
			return errors.New("local-proc 非 dry-run 模式必须指定 -new-cmd")
		}
	}
	if cfg.ReadyURL == "" && !cfg.DryRun {
		return errors.New("非 dry-run 模式必须指定 -ready-url")
	}
	if cfg.CallbackURL != "" && strings.TrimSpace(cfg.ProposalID) == "" {
		return errors.New("指定 -callback-url 时必须同时提供 -proposal-id")
	}
	return nil
}

func executeRollout(ctx context.Context, cfg rolloutConfig) error {
	if cfg.DryRun {
		printDryRun(cfg)
		return nil
	}
	if cfg.Mode == modeLocalProc {
		return executeLocalProcRollout(ctx, cfg)
	}
	return executeComposeRollout(ctx, cfg)
}

func printDryRun(cfg rolloutConfig) {
	if cfg.Mode == modeLocalProc {
		fmt.Printf("[dry-run][local-proc] 1. start new process: %s\n", cfg.NewCmd)
		fmt.Printf("[dry-run][local-proc] 2. poll %s until HTTP 200 (timeout=%s)\n", cfg.ReadyURL, cfg.ReadyWait)
		fmt.Printf("[dry-run][local-proc] 3. on ready failure: terminate new process, keep old pid=%d, callback rolled_back\n", cfg.OldPID)
		fmt.Printf("[dry-run][local-proc] 4. SIGTERM old pid=%d and wait clean exit=0 (grace=%ds)\n", cfg.OldPID, cfg.GraceSec)
		fmt.Printf("[dry-run][local-proc] 5. HMAC callback NotifyRolloutResult (outcome=deployed) -> %s\n", cfg.CallbackURL)
		return
	}
	fmt.Printf("[dry-run][compose] 1. docker compose -p %s -f %s ps -q %s\n", cfg.Project, cfg.ComposeFile, cfg.Service)
	fmt.Printf("[dry-run][compose] 2. docker compose -p %s -f %s up -d --scale %s=2 --no-recreate %s\n", cfg.Project, cfg.ComposeFile, cfg.Service, cfg.Service)
	fmt.Printf("[dry-run][compose] 3. poll %s until HTTP 200 (timeout=%s)\n", cfg.ReadyURL, cfg.ReadyWait)
	fmt.Printf("[dry-run][compose] 4. on ready failure: stop/rm new container, keep old containers, callback rolled_back\n")
	fmt.Printf("[dry-run][compose] 5. docker stop -t %d <old-container-id> && docker rm <old-container-id>\n", cfg.GraceSec)
	fmt.Printf("[dry-run][compose] 6. HMAC callback NotifyRolloutResult (outcome=deployed) -> %s\n", cfg.CallbackURL)
}

func executeComposeRollout(ctx context.Context, cfg rolloutConfig) error {
	oldIDs, err := composeContainerIDs(ctx, cfg)
	if err != nil {
		return err
	}
	oldSet := make(map[string]struct{}, len(oldIDs))
	for _, id := range oldIDs {
		oldSet[id] = struct{}{}
	}
	fmt.Printf("当前运行容器: %v\n", oldIDs)

	if err := runCmd(ctx, "docker", "compose", "-p", cfg.Project, "-f", cfg.ComposeFile, "up", "-d", "--scale", cfg.Service+"=2", "--no-recreate", cfg.Service); err != nil {
		return fmt.Errorf("scale up %s: %w", cfg.Service, err)
	}

	if err := waitReady(ctx, cfg.ReadyURL, cfg.ReadyWait); err != nil {
		reason := fmt.Sprintf("new instance readiness check failed: %v", err)
		fmt.Fprintf(os.Stderr, "%s；执行自动回滚，保留旧容器 %v\n", reason, oldIDs)
		afterIDs, listErr := composeContainerIDs(ctx, cfg)
		if listErr == nil {
			for _, id := range afterIDs {
				if _, isOld := oldSet[id]; isOld {
					continue
				}
				_ = runCmd(ctx, "docker", "stop", "-t", "10", id)
				_ = runCmd(ctx, "docker", "rm", id)
			}
		}
		if cbErr := sendRolloutCallback(ctx, cfg, "rolled_back", reason); cbErr != nil {
			fmt.Fprintf(os.Stderr, "callback rolled_back failed: %v\n", cbErr)
		}
		return fmt.Errorf("%s", reason)
	}

	for _, oldID := range oldIDs {
		fmt.Printf("新实例已就绪，开始排水停止旧容器 %s (grace=%ds)\n", oldID, cfg.GraceSec)
		if err := runCmd(ctx, "docker", "stop", "-t", fmt.Sprintf("%d", cfg.GraceSec), oldID); err != nil {
			reason := fmt.Sprintf("stop old container %s failed: %v", oldID, err)
			_ = sendRolloutCallback(ctx, cfg, "rolled_back", reason)
			return errors.New(reason)
		}
		if err := runCmd(ctx, "docker", "rm", oldID); err != nil {
			return fmt.Errorf("remove old container %s: %w", oldID, err)
		}
	}

	if err := sendRolloutCallback(ctx, cfg, "deployed", ""); err != nil {
		return fmt.Errorf("callback deployed failed: %w", err)
	}
	fmt.Printf("服务 %s 滚动排水完成\n", cfg.Service)
	return nil
}

func executeLocalProcRollout(ctx context.Context, cfg rolloutConfig) error {
	newCmd := exec.CommandContext(ctx, "/bin/sh", "-c", cfg.NewCmd)
	newCmd.Stdout = os.Stdout
	newCmd.Stderr = os.Stderr
	newCmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := newCmd.Start(); err != nil {
		reason := fmt.Sprintf("start new process failed: %v", err)
		_ = sendRolloutCallback(ctx, cfg, "rolled_back", reason)
		return errors.New(reason)
	}
	newPID := newCmd.Process.Pid
	fmt.Printf("已启动新进程 pid=%d，开始探活 %s\n", newPID, cfg.ReadyURL)

	newDone := make(chan error, 1)
	go func() {
		newDone <- newCmd.Wait()
	}()

	if err := waitReadyWithExit(ctx, cfg.ReadyURL, cfg.ReadyWait, newDone); err != nil {
		reason := fmt.Sprintf("new process readiness check failed: %v", err)
		fmt.Fprintf(os.Stderr, "%s；执行自动回滚，终止新进程 pid=%d 并保留旧进程 pid=%d\n", reason, newPID, cfg.OldPID)
		stopProcessGroup(newPID, 5*time.Second)
		if cbErr := sendRolloutCallback(ctx, cfg, "rolled_back", reason); cbErr != nil {
			fmt.Fprintf(os.Stderr, "callback rolled_back failed: %v\n", cbErr)
		}
		return errors.New(reason)
	}

	if strings.TrimSpace(cfg.ExpectedVersion) != "" {
		if err := verifyHealthVersion(ctx, cfg.ReadyURL, cfg.ExpectedVersion); err != nil {
			reason := fmt.Sprintf("new process version check failed: %v", err)
			fmt.Fprintf(os.Stderr, "%s；执行自动回滚，终止新进程 pid=%d 并保留旧进程 pid=%d\n", reason, newPID, cfg.OldPID)
			stopProcessGroup(newPID, 5*time.Second)
			if cbErr := sendRolloutCallback(ctx, cfg, "rolled_back", reason); cbErr != nil {
				fmt.Fprintf(os.Stderr, "callback rolled_back failed: %v\n", cbErr)
			}
			return errors.New(reason)
		}
		fmt.Printf("新进程 pid=%d 版本校验通过 (version=%s)\n", newPID, cfg.ExpectedVersion)
	}

	if strings.TrimSpace(cfg.PIDFile) != "" {
		if err := os.WriteFile(cfg.PIDFile, []byte(fmt.Sprintf("%d\n", newPID)), 0o600); err != nil {
			return fmt.Errorf("write pid file %s: %w", cfg.PIDFile, err)
		}
	}

	fmt.Printf("新进程 pid=%d 已就绪 (/readyz=200)\n", newPID)

	if cfg.OldPID > 0 {
		fmt.Printf("向旧进程 pid=%d 发送 SIGTERM 并等待排空退出 (grace=%ds)\n", cfg.OldPID, cfg.GraceSec)
		if err := terminateAndWaitPID(cfg.OldPID, time.Duration(cfg.GraceSec)*time.Second); err != nil {
			reason := fmt.Sprintf("old process pid=%d drain failed: %v", cfg.OldPID, err)
			_ = sendRolloutCallback(ctx, cfg, "rolled_back", reason)
			return errors.New(reason)
		}
		fmt.Printf("旧进程 pid=%d 已排空退出\n", cfg.OldPID)
	}

	if err := sendRolloutCallback(ctx, cfg, "deployed", ""); err != nil {
		return fmt.Errorf("callback deployed failed: %w", err)
	}
	fmt.Printf("local-proc 服务 %s 滚动排水完成 (new_pid=%d)\n", cfg.Service, newPID)
	return nil
}

func stopProcessGroup(pid int, grace time.Duration) {
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

func isPIDExitedOrZombie(pid int) bool {
	if err := syscall.Kill(pid, 0); err != nil {
		return errors.Is(err, syscall.ESRCH)
	}
	out, err := exec.Command("ps", "-o", "state=", "-p", fmt.Sprintf("%d", pid)).Output()
	if err != nil {
		return true
	}
	state := strings.TrimSpace(string(out))
	return state == "" || strings.HasPrefix(state, "Z")
}

func terminateAndWaitPID(pid int, grace time.Duration) error {
	if isPIDExitedOrZombie(pid) {
		return nil
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return fmt.Errorf("send SIGTERM to pid %d: %w", pid, err)
	}
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if isPIDExitedOrZombie(pid) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("等待旧进程 pid=%d 在 %s 内排空退出超时", pid, grace)
}

func sendRolloutCallback(ctx context.Context, cfg rolloutConfig, outcome, rollbackReason string) error {
	if strings.TrimSpace(cfg.CallbackURL) == "" {
		return nil
	}
	secret := strings.TrimSpace(os.Getenv(cfg.HMACSecretEnv))
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("INTERNAL_HMAC_SECRET"))
	}
	if secret == "" {
		return fmt.Errorf("callback secret env %s (or INTERNAL_HMAC_SECRET) is empty", cfg.HMACSecretEnv)
	}

	parsedURL, err := url.Parse(cfg.CallbackURL)
	if err != nil {
		return fmt.Errorf("parse callback url: %w", err)
	}
	path := parsedURL.Path
	if path == "" {
		path = "/"
	}

	payload := notifyRolloutRequest{
		ProposalID:       cfg.ProposalID,
		Outcome:          outcome,
		GitCommitSHA:     cfg.GitCommitSHA,
		PrevCommitSHA:    cfg.PrevCommitSHA,
		DeployedImageTag: cfg.DeployedImageTag,
		RollbackReason:   rollbackReason,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal callback payload: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.CallbackURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build callback request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	signInternalRequest(req, []byte(secret), path, body, time.Now().UTC())

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("send callback request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil {
			fmt.Fprintf(os.Stderr, "close callback response body: %v\n", closeErr)
		}
	}()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("callback %s returned status %d: %s", outcome, resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	fmt.Printf("HMAC 回调 NotifyRolloutResult 成功 (outcome=%s status=%d)\n", outcome, resp.StatusCode)
	return nil
}

func signInternalRequest(req *http.Request, secret []byte, path string, body []byte, now time.Time) {
	ts := now.UTC().Unix()
	bodySum := sha256.Sum256(body)
	canonical := fmt.Sprintf("%d\n%s\n%s\n%s",
		ts,
		strings.ToUpper(req.Method),
		path,
		hex.EncodeToString(bodySum[:]),
	)
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(canonical))
	sig := hex.EncodeToString(mac.Sum(nil))
	req.Header.Set(headerTimestamp, fmt.Sprintf("%d", ts))
	req.Header.Set(headerSignature, sig)
}

func composeContainerIDs(ctx context.Context, cfg rolloutConfig) ([]string, error) {
	cmd := exec.CommandContext(ctx, "docker", "compose", "-p", cfg.Project, "-f", cfg.ComposeFile, "ps", "-q", cfg.Service)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("list containers for %s: %w", cfg.Service, err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	ids := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			ids = append(ids, trimmed)
		}
	}
	return ids, nil
}

func runCmd(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("exec %s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}

func waitReady(ctx context.Context, targetURL string, timeout time.Duration) error {
	return waitReadyWithExit(ctx, targetURL, timeout, nil)
}

func waitReadyWithExit(ctx context.Context, targetURL string, timeout time.Duration, exitCh <-chan error) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 2 * time.Second}
	for time.Now().Before(deadline) {
		if exitCh != nil {
			select {
			case err := <-exitCh:
				return fmt.Errorf("新进程提前退出: %v", err)
			default:
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return fmt.Errorf("build readyz request: %w", err)
		}
		resp, err := client.Do(req)
		if err == nil {
			if closeErr := resp.Body.Close(); closeErr != nil {
				fmt.Fprintf(os.Stderr, "close readyz response body: %v\n", closeErr)
			}
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("等待 %s 返回 200 超时（%s）", targetURL, timeout)
}

func verifyHealthVersion(ctx context.Context, readyURL, expectedVersion string) error {
	healthURL := strings.Replace(readyURL, "/readyz", "/health", 1)
	client := &http.Client{Timeout: 3 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
	if err != nil {
		return fmt.Errorf("build health request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("get %s: %w", healthURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return fmt.Errorf("decode health json: %w", err)
	}
	if strings.TrimSpace(payload.Version) != strings.TrimSpace(expectedVersion) {
		return fmt.Errorf("version mismatch: expected %q, got %q", expectedVersion, payload.Version)
	}
	return nil
}
