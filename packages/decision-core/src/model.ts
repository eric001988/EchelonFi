import { GoogleGenAI, type Decisions } from '@google/genai';
import { DECISION_QUESTIONS, MODEL_NAME, POSITION_RATIO_TO_MULTIPLIER } from './prompt.js';
import type { ModelStatus, ModelVerdict, RiskPreference } from './types.js';

/** 模型不可用时统一的保守裁决说明（errorMessage 以此开头） */
export const MODEL_UNAVAILABLE_PREFIX = '模型不可用，按用户限制保守跳过';

/**
 * 防挂死兜底（非延迟预算）：决策不设任何毫秒级延迟预算，只有连接 60s 仍无任何响应
 * 才视为模型不可用（防止连接永久挂起），并按用户限制保守跳过。
 */
export const MODEL_HANG_GUARD_MS = 60_000;

/** 可注入的 Decisions API（生产为 GoogleGenAI#decisions，单测用 mock） */
export type DecisionsApi = Pick<GoogleGenAI['decisions'], 'create'>;

/** 统一构造 gemini-decision-2 客户端（v1beta）；无 key 时返回 null */
export function createDecisionsApi(apiKey: string | null): DecisionsApi | null {
  return apiKey
    ? new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } }).decisions
    : null;
}

/**
 * 严格解析有限数值：仅接受有限 number 或非空数值字符串，
 * 拒绝 null / undefined / "" / 空白串 / boolean / 对象数组，防止 JS Number() 隐式转 0。
 */
export function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 解析模型回答；严格取用户自身风险档位的回答，缺关键字段即抛错（不臆测默认值） */
export function parseModelAnswers(
  answers: Record<string, unknown> | undefined | null,
  riskPreference: RiskPreference,
): Pick<ModelVerdict, 'followProbability' | 'suggestedSizeMultiplier' | 'riskScore1To5' | 'marketRegime'> {
  if (!answers || typeof answers !== 'object') {
    throw new Error('gemini-decision-2 响应缺少 answers 字段');
  }
  const get = (k: string) => answers[k] as { type?: string; noul?: unknown; score?: unknown; choice?: unknown } | undefined;

  const pref = get(`allow_${riskPreference}`);
  const followProbability = pref?.type === 'noul' ? parseStrictFiniteNumber(pref.noul) : null;
  if (followProbability === null) throw new Error(`gemini-decision-2 响应缺少 allow_${riskPreference} 有效概率`);

  const ratio = get('position_ratio');
  const suggestedSizeMultiplier =
    ratio?.type === 'choice' ? (POSITION_RATIO_TO_MULTIPLIER[String(ratio.choice)] ?? null) : null;
  if (suggestedSizeMultiplier === null) throw new Error('gemini-decision-2 响应缺少有效 position_ratio');

  const risk = get('risk_level');
  const parsedRiskScore = risk?.type === 'score' ? parseStrictFiniteNumber(risk.score) : null;
  const riskScore1To5 =
    parsedRiskScore !== null ? Math.max(1, Math.min(5, Math.round(parsedRiskScore + 1))) : null;
  const regime = get('market_regime');
  return {
    followProbability,
    suggestedSizeMultiplier,
    riskScore1To5,
    marketRegime: regime?.type === 'choice' ? String(regime.choice) : null,
  };
}

function redactSecrets(msg: string, apiKey?: string | null): string {
  let out = msg;
  if (apiKey) out = out.split(apiKey).join('***');
  return out.replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***').replace(/([?&]key=)[^&\s]+/gi, '$1***');
}

/**
 * 调用 gemini-decision-2（实盘与回测共用）。无延迟预算，一直等待真实结果；
 * 无 key / 报错 / 解析失败 / 触发防挂死兜底时返回不可用结果，由 combineDecision 保守 skip。
 */
export async function evaluateWithModel(
  api: DecisionsApi | null,
  prompt: { input: string },
  riskPreference: RiskPreference,
  opts: { hangGuardMs?: number; redactApiKey?: string | null } = {},
): Promise<ModelVerdict> {
  const startedAt = performance.now();
  const hangGuardMs = opts.hangGuardMs ?? MODEL_HANG_GUARD_MS;
  const unavailable = (
    status: Exclude<ModelStatus, 'ok'>,
    detail: string,
    rawAnswers: Record<string, unknown> | null = null,
  ): ModelVerdict => ({
    status,
    model: MODEL_NAME,
    followProbability: null,
    suggestedSizeMultiplier: null,
    riskScore1To5: null,
    marketRegime: null,
    errorMessage: `${MODEL_UNAVAILABLE_PREFIX}：${redactSecrets(detail, opts.redactApiKey)}`,
    latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    rawAnswers,
  });

  if (!api) return unavailable('no_api_key', '未配置 GEMINI_API_KEY');

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const call = (async () => {
    try {
      const req: Decisions.CreateDecisionRequest & { api_version?: string } = {
        model: MODEL_NAME,
        api_version: 'v1beta',
        input: prompt.input,
        questions: DECISION_QUESTIONS,
      };
      const resp = await api.create(req, { fetch_options: { signal: controller.signal } });
      return { ok: true as const, resp };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  })();
  // 防挂死兜底（非延迟预算），见 MODEL_HANG_GUARD_MS
  const guard = new Promise<'HANG_GUARD'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('HANG_GUARD');
    }, hangGuardMs);
  });
  const result = await Promise.race([call, guard]);
  clearTimeout(timer);

  if (result === 'HANG_GUARD') {
    return unavailable('hang_guard', `连接超过 ${hangGuardMs}ms 防挂死兜底仍无响应`);
  }
  if (!result.ok) return unavailable('error', `SDK 调用失败: ${result.error}`);

  const rawAnswers = (result.resp.answers ?? null) as Record<string, unknown> | null;
  try {
    return {
      status: 'ok',
      model: MODEL_NAME,
      ...parseModelAnswers(rawAnswers, riskPreference),
      errorMessage: null,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      rawAnswers,
    };
  } catch (err) {
    return unavailable('parse_error', `响应解析失败: ${err instanceof Error ? err.message : String(err)}`, rawAnswers);
  }
}
