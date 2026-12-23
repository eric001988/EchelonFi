// Package metrics 提供轻量无重依赖的 Prometheus 文本格式指标注册表。
package metrics

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Counter 为单调递增计数指标。
type Counter struct {
	name  string
	help  string
	value atomic.Uint64
}

// Inc 将计数器加 1。
func (c *Counter) Inc() {
	c.value.Add(1)
}

// Add 将计数器增加指定非负值。
func (c *Counter) Add(delta uint64) {
	c.value.Add(delta)
}

// Load 读取当前计数。
func (c *Counter) Load() uint64 {
	return c.value.Load()
}

// Gauge 为可增减状态指标。
type Gauge struct {
	name  string
	help  string
	value atomic.Int64
}

// Set 设置当前值。
func (g *Gauge) Set(val int64) {
	g.value.Store(val)
}

// Load 读取当前值。
func (g *Gauge) Load() int64 {
	return g.value.Load()
}

// Registry 持有服务内的轻量指标集合。
type Registry struct {
	mu       sync.RWMutex
	service  string
	counters map[string]*Counter
	gauges   map[string]*Gauge
}

// NewRegistry 创建指定服务名的指标注册表。
func NewRegistry(service string) *Registry {
	return &Registry{
		service:  service,
		counters: make(map[string]*Counter),
		gauges:   make(map[string]*Gauge),
	}
}

// Counter 获取或注册计数指标。
func (r *Registry) Counter(name, help string) *Counter {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c, ok := r.counters[name]; ok {
		return c
	}
	c := &Counter{name: name, help: help}
	r.counters[name] = c
	return c
}

// Gauge 获取或注册状态指标。
func (r *Registry) Gauge(name, help string) *Gauge {
	r.mu.Lock()
	defer r.mu.Unlock()
	if g, ok := r.gauges[name]; ok {
		return g
	}
	g := &Gauge{name: name, help: help}
	r.gauges[name] = g
	return g
}

// Render 输出标准 Prometheus exposition text。
func (r *Registry) Render() string {
	r.mu.RLock()
	counterNames := make([]string, 0, len(r.counters))
	for name := range r.counters {
		counterNames = append(counterNames, name)
	}
	gaugeNames := make([]string, 0, len(r.gauges))
	for name := range r.gauges {
		gaugeNames = append(gaugeNames, name)
	}
	sort.Strings(counterNames)
	sort.Strings(gaugeNames)

	var b strings.Builder
	for _, name := range counterNames {
		c := r.counters[name]
		b.WriteString("# HELP ")
		b.WriteString(c.name)
		b.WriteByte(' ')
		b.WriteString(c.help)
		b.WriteByte('\n')
		b.WriteString("# TYPE ")
		b.WriteString(c.name)
		b.WriteString(" counter\n")
		b.WriteString(c.name)
		b.WriteString(`{service=`)
		b.WriteString(strconv.Quote(r.service))
		b.WriteString("} ")
		b.WriteString(strconv.FormatUint(c.Load(), 10))
		b.WriteByte('\n')
	}
	for _, name := range gaugeNames {
		g := r.gauges[name]
		b.WriteString("# HELP ")
		b.WriteString(g.name)
		b.WriteByte(' ')
		b.WriteString(g.help)
		b.WriteByte('\n')
		b.WriteString("# TYPE ")
		b.WriteString(g.name)
		b.WriteString(" gauge\n")
		b.WriteString(g.name)
		b.WriteString(`{service=`)
		b.WriteString(strconv.Quote(r.service))
		b.WriteString("} ")
		b.WriteString(strconv.FormatInt(g.Load(), 10))
		b.WriteByte('\n')
	}
	r.mu.RUnlock()
	return b.String()
}

// Handler 返回标准 /metrics HTTP 处理器。
func (r *Registry) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if _, err := w.Write([]byte(r.Render())); err != nil {
			return
		}
	})
}
