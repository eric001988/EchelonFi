// deploy-rollout.go 实现 Docker Compose 双容器排水滚动框架。
// 硬性安全边界：仅允许操作独立项目 echelonfi-next，严禁触碰旧实例容器。
package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"
)

const allowedComposeProject = "echelonfi-next"

type rolloutConfig struct {
	Project     string
	ComposeFile string
	Service     string
	ReadyURL    string
	GraceSec    int
	ReadyWait   time.Duration
	DryRun      bool
}

func main() {
	var cfg rolloutConfig
	flag.StringVar(&cfg.Project, "project", allowedComposeProject, "Compose 项目名（仅允许 echelonfi-next）")
	flag.StringVar(&cfg.ComposeFile, "file", "infra/docker-compose.yml", "Compose 编排文件路径")
	flag.StringVar(&cfg.Service, "service", "", "待滚动升级的服务名")
	flag.StringVar(&cfg.ReadyURL, "ready-url", "", "新实例 /readyz 探活地址")
	flag.IntVar(&cfg.GraceSec, "grace", 60, "旧容器 SIGTERM 排水宽限秒数")
	flag.DurationVar(&cfg.ReadyWait, "ready-timeout", 60*time.Second, "等待新实例就绪超时")
	flag.BoolVar(&cfg.DryRun, "dry-run", false, "仅打印滚动步骤，不执行 Docker 命令")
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
	if cfg.Project != allowedComposeProject {
		return fmt.Errorf("拒绝操作项目 %q：仅允许 %q", cfg.Project, allowedComposeProject)
	}
	if strings.TrimSpace(cfg.Service) == "" {
		return errors.New("必须指定 -service")
	}
	if strings.Contains(cfg.Service, "0.0.1") {
		return fmt.Errorf("拒绝操作受保护目标 %q", cfg.Service)
	}
	if cfg.GraceSec < 10 {
		return fmt.Errorf("grace=%ds 过短，至少需要 10s", cfg.GraceSec)
	}
	if cfg.ReadyURL == "" && !cfg.DryRun {
		return errors.New("非 dry-run 模式必须指定 -ready-url")
	}
	return nil
}

func executeRollout(ctx context.Context, cfg rolloutConfig) error {
	if cfg.DryRun {
		fmt.Printf("[dry-run] 1. docker compose -p %s -f %s ps -q %s\n", cfg.Project, cfg.ComposeFile, cfg.Service)
		fmt.Printf("[dry-run] 2. docker compose -p %s -f %s up -d --scale %s=2 --no-recreate %s\n", cfg.Project, cfg.ComposeFile, cfg.Service, cfg.Service)
		fmt.Printf("[dry-run] 3. poll %s until HTTP 200 (timeout=%s)\n", cfg.ReadyURL, cfg.ReadyWait)
		fmt.Printf("[dry-run] 4. docker stop -t %d <old-container-id>\n", cfg.GraceSec)
		fmt.Printf("[dry-run] 5. docker rm <old-container-id>\n")
		return nil
	}

	oldIDs, err := composeContainerIDs(ctx, cfg)
	if err != nil {
		return err
	}
	fmt.Printf("当前运行容器: %v\n", oldIDs)

	if err := runCmd(ctx, "docker", "compose", "-p", cfg.Project, "-f", cfg.ComposeFile, "up", "-d", "--scale", cfg.Service+"=2", "--no-recreate", cfg.Service); err != nil {
		return fmt.Errorf("scale up %s: %w", cfg.Service, err)
	}

	if err := waitReady(ctx, cfg.ReadyURL, cfg.ReadyWait); err != nil {
		return fmt.Errorf("new instance readiness check failed: %w", err)
	}

	for _, oldID := range oldIDs {
		fmt.Printf("新实例已就绪，开始排水停止旧容器 %s (grace=%ds)\n", oldID, cfg.GraceSec)
		if err := runCmd(ctx, "docker", "stop", "-t", fmt.Sprintf("%d", cfg.GraceSec), oldID); err != nil {
			return fmt.Errorf("stop old container %s: %w", oldID, err)
		}
		if err := runCmd(ctx, "docker", "rm", oldID); err != nil {
			return fmt.Errorf("remove old container %s: %w", oldID, err)
		}
	}
	fmt.Printf("服务 %s 滚动排水完成\n", cfg.Service)
	return nil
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

func waitReady(ctx context.Context, url string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 3 * time.Second}
	for time.Now().Before(deadline) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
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
		time.Sleep(1 * time.Second)
	}
	return fmt.Errorf("等待 %s 返回 200 超时（%s）", url, timeout)
}
