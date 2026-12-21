// Package buildinfo 提供通过 -ldflags 注入的编译期构建元信息。
package buildinfo

// GitSHA 与 BuildTime 由构建参数注入；禁止在此引入业务版本号字段。
var (
	GitSHA    = "dev"
	BuildTime = "unknown"
)

// Info 描述当前二进制的构建元信息。
type Info struct {
	Service   string `json:"service"`
	GitSHA    string `json:"git_sha"`
	BuildTime string `json:"build_time"`
}

// Snapshot 返回指定服务名的构建元信息快照。
func Snapshot(service string) Info {
	return Info{
		Service:   service,
		GitSHA:    GitSHA,
		BuildTime: BuildTime,
	}
}
