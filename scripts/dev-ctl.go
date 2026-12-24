// dev-ctl.go 管理本机开发聚合 5 进程的启动、端口预检、逆拓扑 -pgid 停服与原子进程记录。
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	stopGraceTimeout = 20 * time.Second
)

func resolveDefaultProjectRoot() string {
	if wd, err := os.Getwd(); err == nil && strings.TrimSpace(wd) != "" {
		return wd
	}
	return "."
}

func resolveDefaultRecordPath() string {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".codex", "process-records", "echelonfi-next-dev.json")
	}
	return filepath.Join(".tmp-logs", "echelonfi-next-dev.json")
}

func resolveFallbackAirPath() string {
	if gp := strings.TrimSpace(os.Getenv("GOPATH")); gp != "" {
		return filepath.Join(gp, "bin", "air")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, "go", "bin", "air")
	}
	return "air"
}

type serviceSpec struct {
	Name  string
	Pkg   string
	Ports []int
}

// 拓扑启动顺序；停服按逆序执行（gateway -> copy-engine -> worker-bundle -> research-bundle -> account-vault）。
var devServices = []serviceSpec{
	{Name: "account-vault", Pkg: "./services/account-vault/cmd", Ports: []int{4202}},
	{Name: "research-bundle", Pkg: "./cmd/research-bundle", Ports: []int{4207}},
	{Name: "worker-bundle", Pkg: "./cmd/worker-bundle", Ports: []int{4218}},
	{Name: "copy-engine", Pkg: "./services/copy-engine/cmd", Ports: []int{4206}},
	{Name: "gateway", Pkg: "./services/gateway/cmd", Ports: []int{4200, 4205, 14200}},
}

type processEntry struct {
	Name      string `json:"name"`
	Purpose   string `json:"purpose"`
	Command   string `json:"command"`
	PID       int    `json:"pid"`
	PGID      int    `json:"pgid"`
	Ports     []int  `json:"ports"`
	StartedAt string `json:"started_at"`
	Status    string `json:"status"`
}

type processRecord struct {
	ProjectPath string         `json:"project_path"`
	UpdatedAt   string         `json:"updated_at"`
	Processes   []processEntry `json:"processes"`
}

func main() {
	action := "start"
	if len(os.Args) > 1 && os.Args[1] != "" && os.Args[1][0] != '-' {
		action = os.Args[1]
		os.Args = append([]string{os.Args[0]}, os.Args[2:]...)
	}

	fs := flag.NewFlagSet("dev-ctl", flag.ExitOnError)
	root := fs.String("root", resolveDefaultProjectRoot(), "项目根目录")
	recordPath := fs.String("record", resolveDefaultRecordPath(), "进程记录 JSON 路径")
	noAir := fs.Bool("no-air", false, "跳过 air 直接使用 go run")
	if err := fs.Parse(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "parse flags: %v\n", err)
		os.Exit(1)
	}

	var err error
	switch action {
	case "start":
		err = runStart(*root, *recordPath, *noAir)
	case "stop":
		err = runStop(*recordPath)
	case "status":
		err = runStatus(*recordPath)
	default:
		err = fmt.Errorf("未知子命令 %q（可选: start | stop | status）", action)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "dev-ctl %s failed: %v\n", action, err)
		os.Exit(1)
	}
}

func resolveAirBin(noAir bool) string {
	if noAir {
		return ""
	}
	if p, err := exec.LookPath("air"); err == nil {
		return p
	}
	if envAir := strings.TrimSpace(os.Getenv("AIR_BIN")); envAir != "" {
		if info, err := os.Stat(envAir); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return envAir
		}
	}
	fallback := resolveFallbackAirPath()
	if info, err := os.Stat(fallback); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
		return fallback
	}
	return ""
}

func checkPortsFree(services []serviceSpec) error {
	for _, svc := range services {
		for _, port := range svc.Ports {
			addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
			conn, err := net.DialTimeout("tcp", addr, 250*time.Millisecond)
			if err == nil {
				if closeErr := conn.Close(); closeErr != nil {
					fmt.Fprintf(os.Stderr, "close probe conn %s: %v\n", addr, closeErr)
				}
				return fmt.Errorf("端口 %s 已被占用（目标服务 %s），中止启动", addr, svc.Name)
			}
		}
	}
	return nil
}

func writeRecordAtomic(path string, rec processRecord) error {
	rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("mkdir record dir: %w", err)
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal record: %w", err)
	}
	data = append(data, '\n')
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return fmt.Errorf("write temp record: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("rename temp record: %w", err)
	}
	return nil
}

func readRecord(path string) (processRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return processRecord{}, fmt.Errorf("read record %s: %w", path, err)
	}
	var rec processRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return processRecord{}, fmt.Errorf("decode record %s: %w", path, err)
	}
	return rec, nil
}

func buildCommand(backendDir, airBin string, svc serviceSpec) (*exec.Cmd, string) {
	if airBin != "" {
		buildCmd := fmt.Sprintf("go build -o /tmp/echelonfi-next-%s %s", svc.Name, svc.Pkg)
		runBin := fmt.Sprintf("/tmp/echelonfi-next-%s", svc.Name)
		args := []string{
			"--build.cmd", buildCmd,
			"--build.bin", runBin,
			"--build.include_ext", "go",
			"--build.exclude_dir", "gen,migrations,sql",
		}
		cmd := exec.Command(airBin, args...)
		cmd.Dir = backendDir
		return cmd, airBin + " (hot-reload " + svc.Pkg + ")"
	}
	cmd := exec.Command("go", "run", svc.Pkg)
	cmd.Dir = backendDir
	return cmd, "go run " + svc.Pkg
}

func resolveSharedDevHMACSecret() (string, error) {
	for _, key := range []string{
		"INTERNAL_HMAC_SECRET",
		"VAULT_INTERNAL_HMAC_SECRET",
		"COPY_ENGINE_INTERNAL_HMAC_SECRET",
		"BACKTEST_INTERNAL_HMAC_SECRET",
		"RESEARCH_INTERNAL_HMAC_SECRET",
	} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate dev hmac secret: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func buildDevChildEnv(sharedHMAC string) []string {
	env := append([]string(nil), os.Environ()...)
	setIfMissing := func(key, val string) {
		if strings.TrimSpace(os.Getenv(key)) == "" {
			env = append(env, key+"="+val)
		}
	}
	setIfMissing("INTERNAL_HMAC_SECRET", sharedHMAC)
	setIfMissing("VAULT_INTERNAL_HMAC_SECRET", sharedHMAC)
	setIfMissing("COPY_ENGINE_INTERNAL_HMAC_SECRET", sharedHMAC)
	setIfMissing("BACKTEST_INTERNAL_HMAC_SECRET", sharedHMAC)
	setIfMissing("RESEARCH_INTERNAL_HMAC_SECRET", sharedHMAC)
	return env
}

func runStart(root, recordPath string, noAir bool) error {
	if err := checkPortsFree(devServices); err != nil {
		return err
	}
	sharedHMAC, err := resolveSharedDevHMACSecret()
	if err != nil {
		return err
	}
	childEnv := buildDevChildEnv(sharedHMAC)
	backendDir := filepath.Join(root, "backend")
	airBin := resolveAirBin(noAir)
	if airBin != "" {
		fmt.Printf("检测到 air: %s\n", airBin)
	} else {
		fmt.Println("未启用 air，使用 go run 启动")
	}

	rec := processRecord{
		ProjectPath: root,
		Processes:   make([]processEntry, 0, len(devServices)),
	}
	var waitWG sync.WaitGroup

	for _, svc := range devServices {
		cmd, displayCmd := buildCommand(backendDir, airBin, svc)
		cmd.Env = childEnv
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			// 已启动的服务按逆序回收。
			_ = stopEntries(rec.Processes)
			waitWG.Wait()
			return fmt.Errorf("start %s: %w", svc.Name, err)
		}
		// 异步 Wait 回收退出子进程，避免 macOS 留下 zombie 进程组干扰 stop。
		waitWG.Add(1)
		go func(c *exec.Cmd, name string) {
			defer waitWG.Done()
			if wErr := c.Wait(); wErr != nil {
				fmt.Fprintf(os.Stderr, "[dev-ctl] %s exited: %v\n", name, wErr)
			}
		}(cmd, svc.Name)
		pgid := cmd.Process.Pid
		rec.Processes = append(rec.Processes, processEntry{
			Name:      svc.Name,
			Purpose:   "EchelonFi 开发聚合服务",
			Command:   displayCmd,
			PID:       cmd.Process.Pid,
			PGID:      pgid,
			Ports:     svc.Ports,
			StartedAt: time.Now().UTC().Format(time.RFC3339),
			Status:    "running",
		})
		if err := writeRecordAtomic(recordPath, rec); err != nil {
			_ = stopEntries(rec.Processes)
			waitWG.Wait()
			return err
		}
		fmt.Printf("已启动 %-16s pid=%d pgid=%d ports=%v\n", svc.Name, cmd.Process.Pid, pgid, svc.Ports)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	fmt.Println("收到退出信号，按逆拓扑顺序停止进程组...")
	stopErr := stopEntries(rec.Processes)
	waitWG.Wait()
	for i := range rec.Processes {
		if !pgidAlive(rec.Processes[i].PGID) {
			rec.Processes[i].Status = "stopped"
		} else {
			rec.Processes[i].Status = "stop_failed"
		}
	}
	if err := writeRecordAtomic(recordPath, rec); err != nil {
		return errors.Join(stopErr, err)
	}
	return stopErr
}

func runStop(recordPath string) error {
	rec, err := readRecord(recordPath)
	if err != nil {
		return err
	}
	stopErr := stopEntries(rec.Processes)
	for i := range rec.Processes {
		if !pgidAlive(rec.Processes[i].PGID) {
			rec.Processes[i].Status = "stopped"
		} else {
			rec.Processes[i].Status = "stop_failed"
		}
	}
	if err := writeRecordAtomic(recordPath, rec); err != nil {
		return errors.Join(stopErr, err)
	}
	return stopErr
}

func runStatus(recordPath string) error {
	rec, err := readRecord(recordPath)
	if err != nil {
		return err
	}
	for _, entry := range rec.Processes {
		alive := pgidAlive(entry.PGID)
		fmt.Printf("%-16s pid=%d pgid=%d alive=%t recorded_status=%s ports=%v\n",
			entry.Name, entry.PID, entry.PGID, alive, entry.Status, entry.Ports)
	}
	return nil
}

func pgidAlive(pgid int) bool {
	if pgid <= 0 {
		return false
	}
	err := syscall.Kill(-pgid, 0)
	return err == nil
}

func stopEntries(entries []processEntry) error {
	var errs []error
	// 逆拓扑停服。
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if entry.PGID <= 0 || !pgidAlive(entry.PGID) {
			continue
		}
		fmt.Printf("正在向 %-16s 进程组 -%d 发送 SIGTERM\n", entry.Name, entry.PGID)
		if err := syscall.Kill(-entry.PGID, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
			errs = append(errs, fmt.Errorf("SIGTERM -%d (%s): %w", entry.PGID, entry.Name, err))
			continue
		}
		deadline := time.Now().Add(stopGraceTimeout)
		for time.Now().Before(deadline) {
			if !pgidAlive(entry.PGID) {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		if pgidAlive(entry.PGID) {
			fmt.Printf("进程组 -%d (%s) 超时未退出，发送 SIGKILL\n", entry.PGID, entry.Name)
			if err := syscall.Kill(-entry.PGID, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
				errs = append(errs, fmt.Errorf("SIGKILL -%d (%s): %w", entry.PGID, entry.Name, err))
			}
		}
	}
	return errors.Join(errs...)
}
