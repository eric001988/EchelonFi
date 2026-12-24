package intel_scraper

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	// ErrUnsafeURL 表示情报源 URL 不符合安全策略（非 HTTP/HTTPS、携带凭据或指向私网/回环地址）。
	ErrUnsafeURL = errors.New("unsafe intel source url")
	// ErrEmptySourceURL 表示情报源 URL 为空。
	ErrEmptySourceURL = errors.New("intel source url is empty")
	// ErrUnsupportedFeedFormat 表示无法识别 HTTP 响应体格式。
	ErrUnsupportedFeedFormat = errors.New("unsupported intel feed format")

	htmlTagPattern = regexp.MustCompile(`<[^>]*>`)
	timeLayouts    = []string{
		time.RFC3339Nano,
		time.RFC3339,
		time.RFC1123Z,
		time.RFC1123,
		time.RFC822Z,
		time.RFC822,
		"Mon, 2 Jan 2006 15:04:05 -0700",
		"Mon, 2 Jan 2006 15:04:05 MST",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05",
		"2006-01-02",
	}
)

// ValidateSourceURL 校验外部情报源 URL 安全性以防范 SSRF。
func ValidateSourceURL(rawURL string, allowPrivateHosts bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, ErrEmptySourceURL
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: parse failed: %w", ErrUnsafeURL, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: disallowed scheme %q", ErrUnsafeURL, parsed.Scheme)
	}
	if parsed.User != nil {
		return nil, fmt.Errorf("%w: embedded userinfo is forbidden", ErrUnsafeURL)
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, fmt.Errorf("%w: host is empty", ErrUnsafeURL)
	}
	if allowPrivateHosts {
		return parsed, nil
	}
	lowerHost := strings.ToLower(host)
	if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") || strings.HasSuffix(lowerHost, ".local") {
		return nil, fmt.Errorf("%w: local hostname %q is forbidden", ErrUnsafeURL, host)
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil && isPrivateOrLocalAddr(addr) {
		return nil, fmt.Errorf("%w: private or local ip %s is forbidden", ErrUnsafeURL, addr)
	}
	return parsed, nil
}

var disallowedExtraPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),  // RFC 6598 CGNAT
	netip.MustParsePrefix("192.0.0.0/24"),   // IETF Protocol Assignments
	netip.MustParsePrefix("198.18.0.0/15"),  // Benchmarking
	netip.MustParsePrefix("169.254.169.254/32"), // Cloud metadata
}

func isPrivateOrLocalAddr(addr netip.Addr) bool {
	addr = addr.Unmap()
	if addr.IsPrivate() ||
		addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() {
		return true
	}
	for _, p := range disallowedExtraPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// NewSafeDialContext 创建在 DNS 解析后复核 IP 的安全拨号器，降低 DNS Rebinding SSRF 风险。
func NewSafeDialContext(timeout time.Duration, allowPrivateHosts bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
	if allowPrivateHosts {
		return dialer.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("split host port %q: %w", addr, err)
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, fmt.Errorf("resolve host %q: %w", host, err)
		}
		var safeIP netip.Addr
		for _, ip := range ips {
			if !isPrivateOrLocalAddr(ip) {
				safeIP = ip
				break
			}
		}
		if !safeIP.IsValid() {
			return nil, fmt.Errorf("%w: host %q resolved only to disallowed addresses", ErrUnsafeURL, host)
		}
		conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(safeIP.String(), port))
		if dialErr != nil {
			return nil, fmt.Errorf("dial %s: %w", addr, dialErr)
		}
		return conn, nil
	}
}

// FetchSource 使用受控超时与重试拉取并解析单个情报源。
func FetchSource(ctx context.Context, client *http.Client, src SourceConfig, cfg Config) ([]RawEntry, error) {
	parsedURL, err := ValidateSourceURL(src.SourceURL, cfg.AllowPrivateHosts)
	if err != nil {
		return nil, err
	}

	attempts := 1 + cfg.MaxRetries
	var lastErr error
	for attempt := range attempts {
		entries, fetchErr := fetchOnce(ctx, client, parsedURL.String(), src, cfg.MaxBodyBytes)
		if fetchErr == nil {
			return entries, nil
		}
		lastErr = fetchErr
		if errors.Is(fetchErr, ErrUnsafeURL) || errors.Is(fetchErr, ErrUnsupportedFeedFormat) || attempt == attempts-1 {
			break
		}
		if client != nil && isResettableConnError(fetchErr) {
			client.CloseIdleConnections()
		}
		delay := cfg.RetryBaseDelay * time.Duration(1<<attempt)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, fmt.Errorf("fetch %s aborted: %w (last error: %w)", src.SourceKey, ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return nil, fmt.Errorf("fetch source %s failed after %d retries: %w", src.SourceKey, cfg.MaxRetries, lastErr)
}

func isResettableConnError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "eof") || strings.Contains(msg, "connection reset") || strings.Contains(msg, "broken pipe")
}

func fetchOnce(ctx context.Context, client *http.Client, targetURL string, src SourceConfig, maxBytes int64) (entries []RawEntry, retErr error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, fmt.Errorf("build request for %s: %w", src.SourceKey, err)
	}
	req.Header.Set("User-Agent", "EchelonFi-IntelScraper/1.0")
	req.Header.Set("Accept", "application/rss+xml, application/atom+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.1")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("http get %s: %w", src.SourceKey, err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close response body for %s: %w", src.SourceKey, closeErr)
		}
	}()

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("unexpected http status %d from %s", resp.StatusCode, src.SourceKey)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes))
	if err != nil {
		return nil, fmt.Errorf("read response body for %s: %w", src.SourceKey, err)
	}
	return ParseFeed(body, resp.Header.Get("Content-Type"), src)
}

// ParseFeed 自动识别并解析 JSON（宏观指数/公告/列表）或 RSS/Atom XML 源内容。
func ParseFeed(body []byte, contentType string, src SourceConfig) ([]RawEntry, error) {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return nil, nil
	}
	ct := strings.ToLower(contentType)
	if strings.Contains(ct, "json") || strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		return ParseJSONFeed([]byte(trimmed), src)
	}
	if strings.Contains(ct, "xml") || strings.Contains(ct, "rss") || strings.Contains(ct, "atom") || strings.HasPrefix(trimmed, "<") {
		return ParseXMLFeed([]byte(trimmed))
	}
	return nil, fmt.Errorf("%w: content-type=%q source=%s", ErrUnsupportedFeedFormat, contentType, src.SourceKey)
}

type rssDocument struct {
	Channel struct {
		Items []rssItem `xml:"item"`
	} `xml:"channel"`
}

type rssItem struct {
	GUID        string `xml:"guid"`
	Title       string `xml:"title"`
	Link        string `xml:"link"`
	Description string `xml:"description"`
	Content     string `xml:"encoded"`
	PubDate     string `xml:"pubDate"`
}

type atomDocument struct {
	Entries []atomEntry `xml:"entry"`
}

type atomEntry struct {
	ID        string     `xml:"id"`
	Title     string     `xml:"title"`
	Summary   string     `xml:"summary"`
	Content   string     `xml:"content"`
	Published string     `xml:"published"`
	Updated   string     `xml:"updated"`
	Links     []atomLink `xml:"link"`
}

type atomLink struct {
	Href string `xml:"href,attr"`
	Rel  string `xml:"rel,attr"`
}

// ParseXMLFeed 解析 RSS 2.0 或 Atom 1.0 XML 文档。
func ParseXMLFeed(data []byte) ([]RawEntry, error) {
	var rss rssDocument
	if err := xml.Unmarshal(data, &rss); err == nil && len(rss.Channel.Items) > 0 {
		out := make([]RawEntry, 0, len(rss.Channel.Items))
		for _, item := range rss.Channel.Items {
			title := cleanText(item.Title)
			if title == "" {
				continue
			}
			summary := cleanText(item.Description)
			if summary == "" {
				summary = cleanText(item.Content)
			}
			link := strings.TrimSpace(item.Link)
			id := strings.TrimSpace(item.GUID)
			if id == "" {
				id = link
			}
			out = append(out, RawEntry{
				SourceItemID:  id,
				Title:         title,
				Summary:       summary,
				URL:           link,
				PublishedAtMs: parseTimestampMs(item.PubDate),
			})
		}
		return out, nil
	}

	var atom atomDocument
	if err := xml.Unmarshal(data, &atom); err == nil && len(atom.Entries) > 0 {
		out := make([]RawEntry, 0, len(atom.Entries))
		for _, entry := range atom.Entries {
			title := cleanText(entry.Title)
			if title == "" {
				continue
			}
			summary := cleanText(entry.Summary)
			if summary == "" {
				summary = cleanText(entry.Content)
			}
			link := pickAtomLink(entry.Links)
			id := strings.TrimSpace(entry.ID)
			if id == "" {
				id = link
			}
			ts := entry.Published
			if strings.TrimSpace(ts) == "" {
				ts = entry.Updated
			}
			out = append(out, RawEntry{
				SourceItemID:  id,
				Title:         title,
				Summary:       summary,
				URL:           link,
				PublishedAtMs: parseTimestampMs(ts),
			})
		}
		return out, nil
	}

	// 合法空 RSS/Atom 文档返回空切片而非错误。
	if strings.Contains(string(data), "<rss") || strings.Contains(string(data), "<feed") {
		return []RawEntry{}, nil
	}
	return nil, fmt.Errorf("%w: unrecognized xml feed", ErrUnsupportedFeedFormat)
}

func pickAtomLink(links []atomLink) string {
	for _, l := range links {
		if (l.Rel == "" || l.Rel == "alternate") && strings.TrimSpace(l.Href) != "" {
			return strings.TrimSpace(l.Href)
		}
	}
	for _, l := range links {
		if strings.TrimSpace(l.Href) != "" {
			return strings.TrimSpace(l.Href)
		}
	}
	return ""
}

// ParseJSONFeed 解析 Alternative.me F&G 宏观指数、Binance CMS 公告及通用 JSON 新闻数组。
func ParseJSONFeed(data []byte, src SourceConfig) ([]RawEntry, error) {
	if src.SourceCategory == "macro_index" || src.SourceKey == "alternative_fng" {
		if macro, ok := tryParseFearAndGreed(data, src); ok {
			return macro, nil
		}
	}
	if cms, ok := tryParseBinanceCMS(data); ok {
		return cms, nil
	}

	var envelope struct {
		Data  json.RawMessage `json:"data"`
		Items json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(data, &envelope); err == nil {
		if len(envelope.Data) > 0 && strings.HasPrefix(strings.TrimSpace(string(envelope.Data)), "[") {
			return parseGenericJSONItems(envelope.Data)
		}
		if len(envelope.Items) > 0 && strings.HasPrefix(strings.TrimSpace(string(envelope.Items)), "[") {
			return parseGenericJSONItems(envelope.Items)
		}
	}

	if strings.HasPrefix(strings.TrimSpace(string(data)), "[") {
		return parseGenericJSONItems(data)
	}
	return nil, fmt.Errorf("%w: unrecognized json feed for %s", ErrUnsupportedFeedFormat, src.SourceKey)
}

func tryParseFearAndGreed(data []byte, src SourceConfig) ([]RawEntry, bool) {
	var fng struct {
		Data []struct {
			Value               string `json:"value"`
			ValueClassification string `json:"value_classification"`
			Timestamp           string `json:"timestamp"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &fng); err != nil || len(fng.Data) == 0 {
		return nil, false
	}
	indexName := "fear_greed_index"
	if src.SourceKey != "" && src.SourceKey != "alternative_fng" {
		indexName = src.SourceKey
	}
	out := make([]RawEntry, 0, len(fng.Data))
	for _, row := range fng.Data {
		val, err := strconv.ParseFloat(strings.TrimSpace(row.Value), 64)
		if err != nil {
			continue
		}
		ts := parseTimestampMs(row.Timestamp)
		if ts <= 0 {
			continue
		}
		cls := strings.TrimSpace(row.ValueClassification)
		out = append(out, RawEntry{
			SourceItemID:   fmt.Sprintf("%s:%d", indexName, ts),
			Title:          fmt.Sprintf("%s %s (%s)", indexName, row.Value, cls),
			PublishedAtMs:  ts,
			IsMacroIndex:   true,
			IndexName:      indexName,
			IndexValue:     val,
			Classification: cls,
		})
	}
	return out, len(out) > 0
}

func tryParseBinanceCMS(data []byte) ([]RawEntry, bool) {
	var cms struct {
		Data struct {
			Catalogs []struct {
				Articles []struct {
					ID          json.RawMessage `json:"id"`
					Code        string          `json:"code"`
					Title       string          `json:"title"`
					ReleaseDate int64           `json:"releaseDate"`
				} `json:"articles"`
			} `json:"catalogs"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &cms); err != nil || len(cms.Data.Catalogs) == 0 {
		return nil, false
	}
	out := make([]RawEntry, 0)
	for _, cat := range cms.Data.Catalogs {
		for _, art := range cat.Articles {
			title := cleanText(art.Title)
			if title == "" {
				continue
			}
			id := strings.Trim(strings.TrimSpace(string(art.ID)), `"`)
			if id == "" {
				id = strings.TrimSpace(art.Code)
			}
			link := ""
			if strings.TrimSpace(art.Code) != "" {
				link = "https://www.binance.com/en/support/announcement/" + strings.TrimSpace(art.Code)
			}
			out = append(out, RawEntry{
				SourceItemID:  id,
				Title:         title,
				URL:           link,
				PublishedAtMs: art.ReleaseDate,
			})
		}
	}
	return out, len(out) > 0
}

func parseGenericJSONItems(data []byte) ([]RawEntry, error) {
	var rawItems []map[string]any
	if err := json.Unmarshal(data, &rawItems); err != nil {
		return nil, fmt.Errorf("parse json feed items: %w", err)
	}
	out := make([]RawEntry, 0, len(rawItems))
	for _, item := range rawItems {
		title := cleanText(firstString(item, "title", "headline", "name"))
		if title == "" {
			continue
		}
		summary := cleanText(firstString(item, "summary", "description", "content", "body"))
		link := strings.TrimSpace(firstString(item, "url", "link", "canonical_url"))
		id := strings.TrimSpace(firstString(item, "id", "guid", "source_item_id"))
		if id == "" {
			id = link
		}
		pubMs := parseAnyTimestampMs(item, "published_at_ms", "published_at", "pubDate", "timestamp", "created_at", "releaseDate")
		out = append(out, RawEntry{
			SourceItemID:  id,
			Title:         title,
			Summary:       summary,
			URL:           link,
			PublishedAtMs: pubMs,
		})
	}
	return out, nil
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		switch typed := v.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return typed
			}
		case float64:
			return strconv.FormatInt(int64(typed), 10)
		}
	}
	return ""
}

func parseAnyTimestampMs(m map[string]any, keys ...string) int64 {
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		switch typed := v.(type) {
		case float64:
			n := int64(typed)
			if n <= 0 {
				continue
			}
			if n < 10_000_000_000 {
				return n * 1000
			}
			return n
		case string:
			if ts := parseTimestampMs(typed); ts > 0 {
				return ts
			}
		}
	}
	return 0
}

func parseTimestampMs(raw string) int64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil && n > 0 {
		if n < 10_000_000_000 {
			return n * 1000
		}
		return n
	}
	for _, layout := range timeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC().UnixMilli()
		}
	}
	return 0
}

func cleanText(raw string) string {
	if raw == "" {
		return ""
	}
	unescaped := html.UnescapeString(raw)
	stripped := htmlTagPattern.ReplaceAllString(unescaped, " ")
	return strings.Join(strings.Fields(strings.TrimSpace(stripped)), " ")
}
