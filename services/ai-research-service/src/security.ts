/**
 * 统一对外部异常与日志文本执行敏感凭据脱敏（覆盖 Gemini API Key、查询串参数及请求头令牌）
 */
export function redactErrorText(
  rawText: string,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  let out = rawText;

  for (const secret of secrets) {
    if (secret && secret.trim().length >= 6) {
      out = out.split(secret.trim()).join('***REDACTED***');
    }
  }

  out = out
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, 'AIza***REDACTED***')
    .replace(/([?&](?:key|api_key|token|secret)=)[^&\s"'`]+/gi, '$1***')
    .replace(/((?:x-goog-api-key|x-admin-token|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;'"`]+/gi, '$1***');

  return out;
}

/**
 * 清洗 AI 生成或拼接的 Markdown 报告，剥离危险 HTML/脚本标签、事件属性、伪协议链接与密钥残留
 */
export function sanitizeReportMarkdown(
  markdown: string,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  const withoutDangerousTags = markdown
    .replace(/<\s*(script|iframe|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|iframe|object|embed)\b[^>]*\/?>/gi, '')
    .replace(/\bon[a-z]+\s*=/gi, 'data-blocked-attr=')
    .replace(/(javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, 'blocked-scheme:');

  return redactErrorText(withoutDangerousTags, secrets);
}
