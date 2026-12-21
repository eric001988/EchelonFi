import { PROB_THRESHOLD } from './prompt.js';
import type { CombinedDecision, ModelVerdict, RiskPreference, RuleVerdict } from './types.js';

/** 模型是否给出了可用于裁决的有效结果 */
export function isModelUsable(model: ModelVerdict): boolean {
  return (
    model.status === 'ok' &&
    model.followProbability !== null &&
    model.suggestedSizeMultiplier !== null
  );
}

/**
 * 统一合成：最终裁决只依赖 ① 模型真实结果 ② 用户限制（硬风控否决 + 风险偏好门槛）。
 * 模型不可用时一律保守 skip，不存在规则层替代裁决。
 */
export function combineDecision(
  rule: RuleVerdict,
  model: ModelVerdict,
  riskPreference: RiskPreference,
): CombinedDecision {
  const threshold = PROB_THRESHOLD[riskPreference];
  if (rule.hardVeto) return { action: 'skip', sizeMultiplier: 0, basis: 'hard_veto', threshold };
  if (!isModelUsable(model)) {
    return { action: 'skip', sizeMultiplier: 0, basis: 'model_unavailable', threshold };
  }
  const prob = model.followProbability!;
  const mult = Math.min(1, Math.max(0, model.suggestedSizeMultiplier!));
  if (prob < threshold || mult <= 0) {
    return { action: 'skip', sizeMultiplier: 0, basis: 'model_below_threshold', threshold };
  }
  return { action: mult < 1 ? 'reduce' : 'follow', sizeMultiplier: mult, basis: 'model', threshold };
}
