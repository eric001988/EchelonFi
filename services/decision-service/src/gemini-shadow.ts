import type { ShadowModelResult } from '@echelonfi/contracts';
import {
  buildPrompt,
  createDecisionsApi,
  DECISION_QUESTIONS,
  SKILL_DECISION_QUESTIONS,
  evaluateWithModel,
  evaluateWithSkillModel,
  MODEL_HANG_GUARD_MS,
  MODEL_UNAVAILABLE_PREFIX,
  type AssembledPrompt,
  type DecisionFeatures,
  type DecisionsApi,
  type ModelVerdict,
  type SkillModelVerdict,
  type RiskPreference,
} from '@echelonfi/decision-core';

export {
  DECISION_QUESTIONS,
  SKILL_DECISION_QUESTIONS,
  MODEL_HANG_GUARD_MS,
  MODEL_UNAVAILABLE_PREFIX,
  type DecisionsApi,
};

/**
 * Gemini Decisions API（gemini-decision-2）调用客户端。
 * 提示词构造、问题集与模型调用完全委托给 @echelonfi/decision-core，保证实盘与回测口径一致。
 */
export class GeminiShadowClient {
  private readonly decisions: DecisionsApi | null;
  private readonly apiKey: string | null;
  private readonly hangGuardMs: number;

  constructor(
    apiKey: string | null,
    options: { decisionsApi?: DecisionsApi; hangGuardMs?: number } = {},
  ) {
    this.apiKey = apiKey;
    this.hangGuardMs = options.hangGuardMs ?? MODEL_HANG_GUARD_MS;
    this.decisions = options.decisionsApi ?? createDecisionsApi(apiKey);
  }

  /**
   * V1 兼容入口：调用 gemini-decision-2 评估 V1 匿名化时点特征。
   */
  async evaluate(params: {
    features: DecisionFeatures;
    riskPreference: RiskPreference;
  }): Promise<{ verdict: ModelVerdict; shadowModel: ShadowModelResult }> {
    const prompt = buildPrompt(params.features, params.riskPreference);
    const verdict = await evaluateWithModel(this.decisions, prompt, params.riskPreference, {
      hangGuardMs: this.hangGuardMs,
      redactApiKey: this.apiKey,
    });

    const shadowModel: ShadowModelResult = {
      executed: verdict.status !== 'no_api_key',
      timedOut: verdict.status === 'hang_guard',
      latencyMs: verdict.latencyMs,
      model: verdict.model,
      followProbability: verdict.followProbability,
      riskScore1To5: verdict.riskScore1To5,
      suggestedSizeMultiplier: verdict.suggestedSizeMultiplier,
      marketRegime: verdict.marketRegime,
      errorMessage: verdict.errorMessage,
      promptInput: prompt.promptInput,
      rawFeedback: {
        status: verdict.status,
        input: prompt.input,
        ...(verdict.rawAnswers ? { answers: verdict.rawAnswers } : {}),
        ...(verdict.errorMessage ? { error: verdict.errorMessage } : {}),
      },
    };

    return { verdict, shadowModel };
  }

  /**
   * V2 决策评估入口：消费 Prompt Assembler 产物与 5 题正交 SKILL_DECISION_QUESTIONS，
   * 完整保留 ChoiceAnswer.probabilities、ScoreAnswer.score、noul 及原始 rawResponse JSON。
   */
  async evaluateWithSkills(
    assembled: AssembledPrompt,
  ): Promise<{ verdict: SkillModelVerdict; shadowModel: ShadowModelResult }> {
    const verdict = await evaluateWithSkillModel(this.decisions, assembled, {
      hangGuardMs: this.hangGuardMs,
      redactApiKey: this.apiKey,
    });

    const shadowModel: ShadowModelResult = {
      executed: verdict.status !== 'no_api_key',
      timedOut: verdict.status === 'hang_guard',
      latencyMs: verdict.latencyMs,
      model: verdict.model,
      followProbability: verdict.followEdgeProb,
      riskScore1To5: verdict.riskScore1To5,
      suggestedSizeMultiplier: verdict.positionExpectedMultiplier,
      marketRegime: null,
      errorMessage: verdict.errorMessage,
      promptInput: assembled.promptInput,
      trapRiskProbability: verdict.trapRiskProb,
      expectedRrScore: verdict.expectedRrScore,
      questionsJson: assembled.questionsJson,
      rawResponseJson: verdict.rawResponseJson,
      rawFeedback: {
        status: verdict.status,
        promptHash: assembled.promptHash,
        assemblerVersion: assembled.assemblerVersion,
        questionsSchemaVersion: assembled.questionsSchemaVersion,
        matchedSkillIds: assembled.matchedSkillIds,
        skillVersions: assembled.skillVersions,
        ...(verdict.positionTierProbabilities
          ? { positionTierProbabilities: verdict.positionTierProbabilities }
          : {}),
        ...(verdict.rawAnswers ? { answers: verdict.rawAnswers } : {}),
        ...(verdict.errorMessage ? { error: verdict.errorMessage } : {}),
      },
    };

    return { verdict, shadowModel };
  }
}
