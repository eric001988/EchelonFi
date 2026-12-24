// Package lifecycle 提供 5 态原子生命周期管理、探针端点与优雅停机执行器。
package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"echelonfi/internal/platform/buildinfo"
)

// State 表示服务生命周期的 5 个严格状态。
type State int32

const (
	StateStarting State = iota
	StateReady
	StateRunning
	StateDraining
	StateExited
)

// String 返回状态的可读名称。
func (s State) String() string {
	switch s {
	case StateStarting:
		return "starting"
	case StateReady:
		return "ready"
	case StateRunning:
		return "running"
	case StateDraining:
		return "draining"
	case StateExited:
		return "exited"
	default:
		return "unknown"
	}
}

// ErrInvalidTransition 表示非法生命周期状态转换。
var ErrInvalidTransition = errors.New("invalid lifecycle state transition")

// Controller 维护服务 5 态原子状态并暴露标准健康探针。
type Controller struct {
	service string
	state   atomic.Int32
}

// NewController 创建初始为 Starting 的生命周期控制器。
func NewController(service string) *Controller {
	c := &Controller{service: service}
	c.state.Store(int32(StateStarting))
	return c
}

// State 返回当前原子状态。
func (c *Controller) State() State {
	return State(c.state.Load())
}

// IsLive 在 Starting/Ready/Running/Draining 均返回 true，仅 Exited 返回 false。
// 排水期维持 /livez=200，防止编排器提前强杀正在排空的进程。
func (c *Controller) IsLive() bool {
	return c.State() != StateExited
}

// IsReady 仅在 Ready 与 Running 返回 true；Draining 期间立即返回 false。
func (c *Controller) IsReady() bool {
	st := c.State()
	return st == StateReady || st == StateRunning
}

// Transition 执行严格单向的状态转换。
func (c *Controller) Transition(target State) error {
	for {
		cur := c.State()
		if !isValidTransition(cur, target) {
			return fmt.Errorf("%w: %s -> %s", ErrInvalidTransition, cur, target)
		}
		if c.state.CompareAndSwap(int32(cur), int32(target)) {
			return nil
		}
	}
}

func isValidTransition(from, to State) bool {
	switch from {
	case StateStarting:
		return to == StateReady || to == StateDraining || to == StateExited
	case StateReady:
		return to == StateRunning || to == StateDraining
	case StateRunning:
		return to == StateDraining
	case StateDraining:
		return to == StateExited
	case StateExited:
		return false
	default:
		return false
	}
}

// RegisterProbes 在给定 ServeMux 上挂载 /livez、/readyz 与 /health 探针端点。
func (c *Controller) RegisterProbes(mux *http.ServeMux) {
	mux.HandleFunc("GET /livez", c.handleLivez)
	mux.HandleFunc("GET /readyz", c.handleReadyz)
	mux.HandleFunc("GET /health", c.handleHealth)
}

func (c *Controller) handleLivez(w http.ResponseWriter, _ *http.Request) {
	if c.IsLive() {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.WriteHeader(http.StatusServiceUnavailable)
}

func (c *Controller) handleReadyz(w http.ResponseWriter, _ *http.Request) {
	if c.IsReady() {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.WriteHeader(http.StatusServiceUnavailable)
}

func (c *Controller) handleHealth(w http.ResponseWriter, _ *http.Request) {
	info := buildinfo.Snapshot(c.service)
	payload := struct {
		buildinfo.Info
		State string `json:"state"`
		Live  bool   `json:"live"`
		Ready bool   `json:"ready"`
	}{
		Info:  info,
		State: c.State().String(),
		Live:  c.IsLive(),
		Ready: c.IsReady(),
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	status := http.StatusOK
	if !c.IsReady() && c.State() == StateExited {
		status = http.StatusServiceUnavailable
	}
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		return
	}
}

// Options 描述 Run 所需的监听与排水回调配置。
type Options struct {
	Service             string
	Addr                string
	DrainTimeout        time.Duration
	Logger              *slog.Logger
	Mux                 *http.ServeMux
	ExtraServers        []*http.Server
	FatalErrCh          <-chan error
	OnStart             func(ctx context.Context) error
	OnDrain             func(ctx context.Context) error
	OnAfterHTTPShutdown func(ctx context.Context) error
}

// Run 绑定系统 SIGINT/SIGTERM 信号，启动 HTTP 探针服务并在收到停机信号时按
// Ready -> Running -> Draining -> Exited 顺序优雅排水退出。
func Run(opts Options) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return RunWithContext(ctx, opts)
}

// RunWithContext 使用外部传入的上下文驱动完整生命周期，便于单元测试验证优雅退出。
func RunWithContext(ctx context.Context, opts Options) error {
	if opts.DrainTimeout <= 0 {
		opts.DrainTimeout = 30 * time.Second
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	mux := opts.Mux
	if mux == nil {
		mux = http.NewServeMux()
	}

	ctrl := NewController(opts.Service)
	ctrl.RegisterProbes(mux)

	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp", opts.Addr)
	if err != nil {
		return fmt.Errorf("listen %s for %s: %w", opts.Addr, opts.Service, err)
	}

	mainSrv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	errCh := make(chan error, 1+len(opts.ExtraServers))
	go func() {
		if serveErr := mainSrv.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- fmt.Errorf("main http serve: %w", serveErr)
		}
	}()

	for _, extra := range opts.ExtraServers {
		srv := extra
		go func() {
			if serveErr := srv.ListenAndServe(); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
				errCh <- fmt.Errorf("extra http serve %s: %w", srv.Addr, serveErr)
			}
		}()
	}

	workCtx, cancelWork := context.WithCancel(ctx)
	defer cancelWork()

	if opts.OnStart != nil {
		if startErr := opts.OnStart(workCtx); startErr != nil {
			cancelWork()
			errs := []error{fmt.Errorf("on start %s: %w", opts.Service, startErr)}
			if trErr := ctrl.Transition(StateDraining); trErr != nil {
				errs = append(errs, trErr)
			}
			drainCtx, cancelDrain := context.WithTimeout(context.Background(), opts.DrainTimeout)
			if shutErr := mainSrv.Shutdown(drainCtx); shutErr != nil {
				errs = append(errs, fmt.Errorf("shutdown main server after start failure: %w", shutErr))
			}
			for _, extra := range opts.ExtraServers {
				if shutErr := extra.Shutdown(drainCtx); shutErr != nil {
					errs = append(errs, fmt.Errorf("shutdown extra server %s after start failure: %w", extra.Addr, shutErr))
				}
			}
			cancelDrain()
			if trErr := ctrl.Transition(StateExited); trErr != nil {
				errs = append(errs, trErr)
			}
			return errors.Join(errs...)
		}
	}

	if trErr := ctrl.Transition(StateReady); trErr != nil {
		return trErr
	}
	if trErr := ctrl.Transition(StateRunning); trErr != nil {
		return trErr
	}
	logger.Info("service running", slog.String("addr", ln.Addr().String()), slog.String("state", ctrl.State().String()))

	var runErr error
	select {
	case <-ctx.Done():
		logger.Info("shutdown signal received, entering draining")
	case srvErr := <-errCh:
		runErr = srvErr
		logger.Error("http server exited unexpectedly", slog.String("error", srvErr.Error()))
	case fatalErr := <-opts.FatalErrCh:
		if fatalErr != nil {
			runErr = fatalErr
			logger.Error("background worker exited unexpectedly, draining service", slog.String("error", fatalErr.Error()))
		}
	}

	// 进入排水态：/readyz 立即 503，/livez 保持 200。
	if trErr := ctrl.Transition(StateDraining); trErr != nil && runErr == nil {
		runErr = trErr
	}
	cancelWork()

	drainCtx, cancelDrain := context.WithTimeout(context.Background(), opts.DrainTimeout)
	defer cancelDrain()

	if opts.OnDrain != nil {
		if drainErr := opts.OnDrain(drainCtx); drainErr != nil && runErr == nil {
			runErr = fmt.Errorf("on drain %s: %w", opts.Service, drainErr)
		}
	}

	if shutErr := mainSrv.Shutdown(drainCtx); shutErr != nil && runErr == nil {
		runErr = fmt.Errorf("shutdown main server: %w", shutErr)
	}
	for _, extra := range opts.ExtraServers {
		if shutErr := extra.Shutdown(drainCtx); shutErr != nil && runErr == nil {
			runErr = fmt.Errorf("shutdown extra server %s: %w", extra.Addr, shutErr)
		}
	}
	if opts.OnAfterHTTPShutdown != nil {
		if afterErr := opts.OnAfterHTTPShutdown(drainCtx); afterErr != nil && runErr == nil {
			runErr = fmt.Errorf("on after http shutdown %s: %w", opts.Service, afterErr)
		}
	}

	if trErr := ctrl.Transition(StateExited); trErr != nil && runErr == nil {
		runErr = trErr
	}
	logger.Info("service exited cleanly", slog.String("state", ctrl.State().String()))
	return runErr
}
