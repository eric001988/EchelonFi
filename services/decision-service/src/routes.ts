import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  ActivateSkillVersionRequestSchema,
  CreatePromptSkillRequestSchema,
  DecisionLogQuerySchema,
  EvaluateRequestSchema,
  ModelConversationQuerySchema,
  PromptSkillQuerySchema,
  type EvaluateRequest,
  type EvaluateResponse,
  type NetworkMode,
  type RuleLayerResult,
  type ShadowModelResult,
} from '@echelonfi/contracts';
import {
  REFINED_MAX_MATCHED_SKILLS,
  REFINED_SKILL_VERSION,
  REFINED_BASE_SKILL_VERSION,
  assembleDecisionPrompt,
  assembleRefinedDecisionPrompt,
  buildDecisionFeatures,
  buildSkillDecisionFeatures,
  combineDecision,
  combineSkillDecision,
  createHlHttpPitSource,
  REFINED_DECISION_QUESTIONS,
  REFINED_BASE_DECISION_QUESTIONS,
  DEFAULT_DECISION_SKILLS,
  evaluateSkillHardVeto,
  evaluateRules,
  isRefinedSkillSet,
  isRefinedSkillVersion,
  isModelUsable,
  isSkillModelUsable,
  matchDecisionSkills,
  MODEL_NAME,
  MODEL_UNAVAILABLE_PREFIX,
  PROB_THRESHOLD,
  type ExtendedPointInTimeSource,
  type SkillModelVerdict,
  type PointInTimeSource,
  type SkillUserLimits,
} from '@echelonfi/decision-core';
import { AppError, parseWithSchema } from '@echelonfi/service-kit';
import type { DecisionConfig } from './config.js';
import type { ModelConversationStore, ModelDecisionChRow } from './conversation-store.js';
import type { GeminiShadowClient } from './gemini-shadow.js';
import { resolveMarketSnapshot } from './intel-client.js';
import type { DecisionRepository } from './repository.js';
import type { PromptSkillsStore } from './skills-repository.js';

/** 允许调用方 asOfMs 与服务端时钟的最大向前偏差（防止传入未来时刻） */
const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;

export interface RegisterDecisionRoutesParams {
  app: FastifyInstance;
  config: DecisionConfig;
  repo: Pick<DecisionRepository, 'insertDecision' | 'listDecisions'>;
  geminiClient: Pick<GeminiShadowClient, 'evaluate'> & Partial<Pick<GeminiShadowClient, 'evaluateWithSkills'>>;
  /** V1 兼容：可选注入时点数据源工厂（单测注入内存数组源） */
  pitSourceFactory?: (network: NetworkMode) => PointInTimeSource;
  /** V2 点时数据源工厂（生产为 ClickHousePitSource + 实时热窗，单测可注入 RichArrayPitSource） */
  richPitSourceFactory?: (network: NetworkMode) => PointInTimeSource | ExtendedPointInTimeSource;
  /** PG decision.prompt_skills 仓库（未传则回退内存默认 8 套 Skill） */
  skillsStore?: PromptSkillsStore;
  /** CH echelonfi.model_decisions 完整对话仓库（未传则不写真实 CH，防止单测污染） */
  conversationStore?: ModelConversationStore;
  /** 动态 371+ 币种列表提供器（供匿名化静态安检门扫描） */
  dynamicTickersProvider?: () => readonly string[];
  /** 可选：让旧入口 POST /v1/evaluate 也走 V2 引擎（生产默认 true，未传时保持 V1 向后兼容） */
  enableSkillEngineOnDefaultEvaluate?: boolean;
  /** 可选注入时钟（便于单测确定性验证） */
  nowFn?: () => number;
  /** 可选注入 intel 快照 fetch（便于单测验证） */
  snapshotFetchImpl?: typeof fetch;
}

/** 注册决策机器人服务 REST 路由（V1 兼容 + V2 Skill/Assembler/CH 完整对话落盘） */
export function registerDecisionRoutes(params: RegisterDecisionRoutesParams): void {
  const { app, config, repo, geminiClient, skillsStore, conversationStore } = params;
  const pitSourceFactory =
    params.pitSourceFactory ?? ((network: NetworkMode) => createHlHttpPitSource({ network }));
  const richPitSourceFactory = params.richPitSourceFactory ?? pitSourceFactory;
  const nowFn = params.nowFn ?? Date.now;
  const useV2OnLegacy = Boolean(params.enableSkillEngineOnDefaultEvaluate && geminiClient.evaluateWithSkills);

  /**
   * V1 向后兼容评估处理器（保障既有 decision-service 9/9 单测 100% 零回归）
   */
  const handleBasicEvaluate = async (body: EvaluateRequest, startNs: bigint): Promise<EvaluateResponse> => {
    const nowMs = nowFn();

    if (body.asOfMs !== undefined && body.asOfMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
      throw new AppError(
        'VALIDATION_ERROR',
        `asOfMs (${body.asOfMs}) 晚于当前时刻 (${nowMs})，拒绝未来决策时刻`,
        400,
      );
    }
    const asOfMs = body.asOfMs ?? nowMs;
    const signalTimeMs = body.signalTimeMs ?? null;

    const pitSource = pitSourceFactory(body.network);
    const [features, snapshotResult] = await Promise.all([
      buildDecisionFeatures(pitSource, {
        whale: body.whaleAddress,
        coin: body.coin,
        side: body.side,
        action: body.action,
        whalePx: Number(body.whalePx),
        whaleSz: Number(body.whaleSz),
        whaleLeverage: body.whaleLeverage ?? null,
        asOfMs,
      }),
      resolveMarketSnapshot({
        provided: body.snapshot,
        coin: body.coin,
        network: body.network,
        intelServiceUrl: config.intelServiceUrl,
        timeoutMs: config.intelFetchTimeoutMs,
        asOfMs,
        maxSnapshotAgeMs: config.maxSnapshotAgeMs,
        nowMs,
        fetchImpl: params.snapshotFetchImpl,
        logger: app.log,
      }),
    ]);

    const ruleVerdict = evaluateRules(features, {
      riskPreference: body.riskPreference,
      allowedCoins: config.allowedCoins,
      whaleStatus: body.whaleStatus ?? null,
    });

    const ruleLayer: RuleLayerResult = {
      passed: !ruleVerdict.hardVeto,
      hardVeto: ruleVerdict.hardVeto,
      vetoReason: ruleVerdict.vetoReasons.length > 0 ? ruleVerdict.vetoReasons.join('; ') : null,
      baseScore: ruleVerdict.hardVeto ? 0 : 100,
      baseSizeMultiplier: ruleVerdict.hardVeto ? 0 : 1,
    };

    const { verdict: modelVerdict, shadowModel } = await geminiClient.evaluate({
      features,
      riskPreference: body.riskPreference,
    });

    const totalLatencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(2),
    );

    const shadowMode = config.shadowMode;
    const decision = shadowMode
      ? {
          action: 'follow' as const,
          sizeMultiplier: 1,
          basis: 'shadow_mode' as const,
          threshold: PROB_THRESHOLD[body.riskPreference],
        }
      : combineDecision(ruleVerdict, modelVerdict, body.riskPreference);

    const modelUsable = isModelUsable(modelVerdict);
    const finalRiskLevel =
      modelVerdict.riskScore1To5 ?? (ruleVerdict.hardVeto || !modelUsable ? 5 : 3);

    const reasonParts: string[] = [
      ruleVerdict.hardVeto ? `硬风控否决: ${ruleLayer.vetoReason}` : '硬风控通过',
      `决策时刻asOf=${new Date(asOfMs).toISOString()}` +
        (features.market.lastBarCloseMs
          ? `(最近收盘1hK线=${new Date(features.market.lastBarCloseMs).toISOString()})`
          : '(无可用1hK线)'),
      snapshotResult.warning
        ? `审计快照: ${snapshotResult.warning}`
        : `审计快照时间: ${snapshotResult.snapshotTime} (${snapshotResult.source})`,
      ...(features.dataErrors.length > 0 ? [`特征数据告警: ${features.dataErrors.join('; ')}`] : []),
      !modelUsable
        ? (modelVerdict.errorMessage ?? `${MODEL_UNAVAILABLE_PREFIX}：模型未返回有效结果`)
        : `Gemini裁决(prob=${modelVerdict.followProbability}, 用户门槛(${body.riskPreference})=${decision.threshold}, 建议系数=${modelVerdict.suggestedSizeMultiplier}, regime=${modelVerdict.marketRegime ?? 'N/A'})`,
      shadowMode
        ? '影子模式恒定放行(1.0)'
        : `决策执行: ${decision.action} (仓位系数 ×${decision.sizeMultiplier.toFixed(2)}, 依据=${decision.basis})`,
    ];
    const reason = reasonParts.join(' | ');

    const degradedToRuleLayer = false;
    const featuresRecord = features as unknown as Record<string, unknown>;

    const inserted = await repo.insertDecision({
      signalId: body.signalId,
      network: body.network,
      whaleAddress: body.whaleAddress,
      coin: body.coin,
      action: decision.action,
      sizeMultiplier: decision.sizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer,
      shadowModel,
      asOfMs,
      signalTimeMs,
      snapshotTime: snapshotResult.snapshotTime,
      features: featuresRecord,
    });

    return {
      decisionId: inserted.id,
      signalId: body.signalId,
      action: decision.action,
      sizeMultiplier: decision.sizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer,
      shadowModel,
      evaluatedAt: inserted.createdAt,
      asOfMs,
      signalTimeMs,
      snapshotTime: snapshotResult.snapshotTime,
      features: featuresRecord,
    };
  };

  /**
   * V2 决策评估处理器：
   * 1. 严格拒绝未来 asOfMs；
   * 2. 通过 ClickHousePitSource（或注入的 V2 源）零前视构造 SkillDecisionFeatures；
   * 3. 从 PG decision.prompt_skills 加载活跃 Skill 并执行 matchDecisionSkills + assembleDecisionPrompt（内置 371-Ticker 静态安检门）；
   * 4. 执行硬风控否决 + 无延迟预算 evaluateWithSkillModel（仅 60s 防挂死）+ combineSkillDecision（含 1.25x 四重护栏）；
   * 5. 无论成功/跳过/报错，同步落盘 PG decision.decisions 与 CH echelonfi.model_decisions（全部 37 列）。
   */
  const handleSkillEvaluate = async (body: EvaluateRequest, startNs: bigint): Promise<EvaluateResponse> => {
    const nowMs = nowFn();

    if (body.asOfMs !== undefined && body.asOfMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
      throw new AppError(
        'VALIDATION_ERROR',
        `asOfMs (${body.asOfMs}) 晚于当前时刻 (${nowMs})，拒绝未来决策时刻`,
        400,
      );
    }
    const asOfMs = body.asOfMs ?? nowMs;
    const signalTimeMs = body.signalTimeMs ?? null;
    const decisionUuid = randomUUID();

    const pitSource = richPitSourceFactory(body.network);
    const [richFeatures, snapshotResult, activeSkills] = await Promise.all([
      buildSkillDecisionFeatures(
        pitSource,
        {
          whale: body.whaleAddress,
          coin: body.coin,
          side: body.side,
          action: body.action,
          whalePx: Number(body.whalePx),
          whaleSz: Number(body.whaleSz),
          whaleLeverage: body.whaleLeverage ?? null,
          asOfMs,
          tid: body.tid ?? null,
          oid: body.oid ?? null,
          twapId: body.twapId ?? null,
          startPosition: body.startPosition ?? null,
          dir: body.dir ?? null,
        },
        {
          riskPreference: body.riskPreference,
          totalMarginUtilizationPct: body.portfolioContext?.totalMarginUtilizationPct,
          sameDirectionExposurePct: body.portfolioContext?.sameDirectionExposurePct,
          sameAssetExistingExposurePct: body.portfolioContext?.sameAssetExistingExposurePct,
          openPositionsCount: body.portfolioContext?.openPositionsCount,
          dailyPnlPct: body.portfolioContext?.dailyPnlPct,
          dailyMaxLossPct: body.portfolioContext?.dailyMaxLossPct,
          distanceToDailyCircuitBreakerPct:
            body.portfolioContext?.distanceToDailyCircuitBreakerPct,
          userMaxAllowedMultiplier: body.portfolioContext?.userMaxAllowedMultiplier,
        },
      ),
      resolveMarketSnapshot({
        provided: body.snapshot,
        coin: body.coin,
        network: body.network,
        intelServiceUrl: config.intelServiceUrl,
        timeoutMs: config.intelFetchTimeoutMs,
        asOfMs,
        maxSnapshotAgeMs: config.maxSnapshotAgeMs,
        nowMs,
        fetchImpl: params.snapshotFetchImpl,
        logger: app.log,
      }),
      skillsStore
        ? skillsStore.listActiveSkillDefinitions().catch((err) => {
            app.log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              '读取 PG 活跃 Skill 失败，回退内置默认 8 套 Skill',
            );
            return [...DEFAULT_DECISION_SKILLS];
          })
        : Promise.resolve([...DEFAULT_DECISION_SKILLS]),
    ]);

    const effectiveSkills =
      activeSkills.length > 0 ? activeSkills : [...DEFAULT_DECISION_SKILLS];
    const useArenaFusion = isRefinedSkillSet(effectiveSkills);
    const fusionVersion =
      effectiveSkills[0]?.version && isRefinedSkillVersion(effectiveSkills[0].version)
        ? effectiveSkills[0].version
        : REFINED_BASE_SKILL_VERSION;
    const fusionQuestions =
      fusionVersion === REFINED_SKILL_VERSION
        ? REFINED_DECISION_QUESTIONS
        : REFINED_BASE_DECISION_QUESTIONS;
    const skillMatch = matchDecisionSkills(
      richFeatures,
      effectiveSkills,
      useArenaFusion ? REFINED_MAX_MATCHED_SKILLS : 3,
    );
    const dynamicTickers = params.dynamicTickersProvider?.();
    const assembled = useArenaFusion
      ? assembleRefinedDecisionPrompt(richFeatures, skillMatch, {
          dynamicTickers,
          assemblerVersion: fusionVersion,
          questions: fusionQuestions,
          questionsSchemaVersion: fusionVersion,
        })
      : assembleDecisionPrompt(richFeatures, skillMatch, {
          dynamicTickers,
        });

    const limits: SkillUserLimits = {
      riskPreference: body.riskPreference,
      allowedCoins: config.allowedCoins,
      whaleStatus: body.whaleStatus ?? null,
      maxAllowedMultiplier: body.portfolioContext?.userMaxAllowedMultiplier ?? null,
      matchedSkillIds: assembled.matchedSkillIds,
    };
    const ruleVerdict = evaluateSkillHardVeto(richFeatures, limits);

    const ruleLayer: RuleLayerResult = {
      passed: !ruleVerdict.hardVeto,
      hardVeto: ruleVerdict.hardVeto,
      vetoReason: ruleVerdict.vetoReasons.length > 0 ? ruleVerdict.vetoReasons.join('; ') : null,
      baseScore: ruleVerdict.hardVeto ? 0 : 100,
      baseSizeMultiplier: ruleVerdict.hardVeto ? 0 : 1,
    };

    let modelVerdict: SkillModelVerdict;
    let shadowModel: ShadowModelResult;
    let chModelStatus: string;

    if (ruleVerdict.hardVeto) {
      chModelStatus = 'skipped_hard_veto';
      modelVerdict = {
        status: 'error',
        model: MODEL_NAME,
        questionsSchemaVersion: assembled.questionsSchemaVersion,
        followEdgeProb: null,
        trapRiskProb: null,
        expectedRrScore: null,
        positionTierChoice: null,
        positionTierProbabilities: null,
        positionExpectedMultiplier: null,
        riskSeverityContinuous: null,
        riskScore1To5: null,
        errorMessage: null,
        latencyMs: 0,
        rawAnswers: null,
        rawResponse: null,
        rawAnswersJson: '{}',
        rawResponseJson: '',
      };
      shadowModel = {
        executed: false,
        timedOut: false,
        latencyMs: 0,
        model: MODEL_NAME,
        followProbability: null,
        riskScore1To5: null,
        suggestedSizeMultiplier: null,
        marketRegime: null,
        errorMessage: null,
        promptInput: assembled.promptInput,
        questionsJson: assembled.questionsJson,
        rawResponseJson: '',
        rawFeedback: {
          status: 'skipped_hard_veto',
          promptHash: assembled.promptHash,
          matchedSkillIds: assembled.matchedSkillIds,
        },
      };
    } else if (!geminiClient.evaluateWithSkills) {
      throw new AppError('INTERNAL_ERROR', 'GeminiShadowClient 未提供 evaluateWithSkills 实现', 500);
    } else {
      const evaluated = await geminiClient.evaluateWithSkills(assembled);
      modelVerdict = evaluated.verdict;
      shadowModel = evaluated.shadowModel;
      chModelStatus = modelVerdict.status;
    }

    const totalLatencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(2),
    );

    const shadowMode = config.shadowMode;
    const combinedV2 = combineSkillDecision(ruleVerdict, modelVerdict, richFeatures, limits, {
      matchedSkillIds: assembled.matchedSkillIds,
    });

    const finalAction: 'follow' | 'reduce' | 'skip' = shadowMode ? 'follow' : combinedV2.action;
    const finalSizeMultiplier = shadowMode ? 1 : combinedV2.sizeMultiplier;
    const finalBasis = shadowMode ? ('shadow_mode' as const) : combinedV2.basis;
    const isBoosted = finalSizeMultiplier > 1;
    const modelUsable = !ruleVerdict.hardVeto && isSkillModelUsable(modelVerdict);
    const finalRiskLevel =
      modelVerdict.riskScore1To5 ?? (ruleVerdict.hardVeto || !modelUsable ? 5 : 3);

    const reasonParts: string[] = [
      ruleVerdict.hardVeto ? `硬风控否决: ${ruleLayer.vetoReason}` : '硬风控通过',
      `Skill命中=[${assembled.matchedSkillIds.join(',') || 'base-neutral'}]`,
      `决策时刻asOf=${new Date(asOfMs).toISOString()}`,
      snapshotResult.warning
        ? `审计快照: ${snapshotResult.warning}`
        : `审计快照时间: ${snapshotResult.snapshotTime} (${snapshotResult.source})`,
      ...(richFeatures.dataErrors.length > 0
        ? [`特征数据告警: ${richFeatures.dataErrors.join('; ')}`]
        : []),
      ruleVerdict.hardVeto
        ? '硬风控已否决，跳过模型调用'
        : !modelUsable
          ? (modelVerdict.errorMessage ?? `${MODEL_UNAVAILABLE_PREFIX}：模型未返回有效结果`)
          : `GeminiV2裁决(edge=${modelVerdict.followEdgeProb}, trap=${modelVerdict.trapRiskProb}, rr=${modelVerdict.expectedRrScore}, mProb=${modelVerdict.positionExpectedMultiplier}, mRaw=${combinedV2.rawExpectedMultiplier}, sev=${modelVerdict.riskSeverityContinuous})`,
      ...(combinedV2.boostBlockedReasons.length > 0
        ? [`放大护栏拦截: ${combinedV2.boostBlockedReasons.join('; ')}`]
        : []),
      ...(combinedV2.portfolioCapApplied ? [`组合封顶: ${combinedV2.portfolioCapApplied}`] : []),
      shadowMode
        ? '影子模式恒定放行(1.0)'
        : `决策执行: ${finalAction} (仓位系数 ×${finalSizeMultiplier.toFixed(2)}, 依据=${finalBasis})`,
    ];
    const reason = reasonParts.join(' | ');

    const degradedToRuleLayer = false;
    const featuresRecord = richFeatures as unknown as Record<string, unknown>;

    const inserted = await repo.insertDecision({
      id: decisionUuid,
      signalId: body.signalId,
      network: body.network,
      whaleAddress: body.whaleAddress,
      coin: body.coin,
      action: finalAction,
      sizeMultiplier: finalSizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer,
      shadowModel,
      asOfMs,
      signalTimeMs,
      snapshotTime: snapshotResult.snapshotTime,
      features: featuresRecord,
      datasetDecisionId: decisionUuid,
      assemblerVersion: assembled.assemblerVersion,
      matchedSkillIds: assembled.matchedSkillIds,
      decisionBasis: finalBasis,
    });

    const effectiveDecisionId = inserted.id || decisionUuid;
    const chMode = body.mode ?? (shadowMode ? 'shadow' : 'live');

    if (conversationStore) {
      const chRow: ModelDecisionChRow = {
        decision_id: effectiveDecisionId,
        signal_id: body.signalId,
        user_id: body.userId ?? '',
        subscription_id: body.subscriptionId ?? '',
        network: body.network,
        mode: chMode,
        experiment_round_id: body.experimentRoundId ?? '',
        as_of_ms: asOfMs,
        trader_address: body.whaleAddress.trim().toLowerCase(),
        coin: richFeatures.signal.coin,
        asset_class: richFeatures.signal.assetClass,
        side: body.side,
        signal_action: body.action,
        risk_preference: body.riskPreference,
        model_name: modelVerdict.model,
        assembler_version: assembled.assemblerVersion,
        questions_schema_version: assembled.questionsSchemaVersion,
        matched_skill_ids: assembled.matchedSkillIds,
        skill_versions: assembled.skillVersions,
        prompt_hash: assembled.promptHash,
        features_v2_json: JSON.stringify(richFeatures),
        assembled_prompt_input: assembled.input,
        questions_json: assembled.questionsJson,
        model_status: chModelStatus,
        latency_ms: modelVerdict.latencyMs > 0 ? modelVerdict.latencyMs : totalLatencyMs,
        raw_response_json: modelVerdict.rawResponseJson,
        raw_answers_json: modelVerdict.rawAnswersJson,
        error_message: modelVerdict.errorMessage ?? '',
        follow_probability: modelVerdict.followEdgeProb,
        risk_score_1_to_5: modelVerdict.riskScore1To5,
        raw_expected_multiplier: combinedV2.rawExpectedMultiplier,
        final_action: finalAction,
        final_size_multiplier: finalSizeMultiplier,
        is_boosted: isBoosted ? 1 : 0,
        decision_basis: finalBasis,
        hard_veto_reasons: ruleVerdict.vetoReasons,
        created_at_ms: nowFn(),
      };
      try {
        await conversationStore.insertConversation(chRow);
      } catch (err) {
        app.log.error(
          {
            decisionId: effectiveDecisionId,
            signalId: body.signalId,
            err: err instanceof Error ? err.message : String(err),
          },
          'ClickHouse echelonfi.model_decisions 完整对话记录写入失败',
        );
      }
    }

    // 异步非阻塞前向 Shadow 观察候选版本（如 0.0.2-refined）：绝不阻塞主链路或影响线上活跃决策结果
    if (
      chMode === 'live' &&
      config.shadowCandidateVersion &&
      config.shadowCandidateVersion !== assembled.assemblerVersion &&
      skillsStore?.listSkillDefinitionsByVersion &&
      conversationStore &&
      geminiClient.evaluateWithSkills &&
      !ruleVerdict.hardVeto
    ) {
      const candidateVersion = config.shadowCandidateVersion;
      const evalV2Fn = geminiClient.evaluateWithSkills.bind(geminiClient);
      void (async () => {
        try {
          const shadowSkills = await skillsStore.listSkillDefinitionsByVersion!(candidateVersion);
          if (shadowSkills.length === 0) return;
          const shadowUseFusion = isRefinedSkillSet(shadowSkills);
          const shadowMatch = matchDecisionSkills(
            richFeatures,
            shadowSkills,
            shadowUseFusion ? REFINED_MAX_MATCHED_SKILLS : 3,
          );
          const shadowQuestions =
            candidateVersion === REFINED_SKILL_VERSION
              ? REFINED_DECISION_QUESTIONS
              : REFINED_BASE_DECISION_QUESTIONS;
          const shadowAssembled = shadowUseFusion
            ? assembleRefinedDecisionPrompt(richFeatures, shadowMatch, {
                dynamicTickers,
                assemblerVersion: candidateVersion,
                questions: shadowQuestions,
                questionsSchemaVersion: candidateVersion,
              })
            : assembleDecisionPrompt(richFeatures, shadowMatch, {
                dynamicTickers,
                assemblerVersion: candidateVersion,
              });
          const shadowLimits: SkillUserLimits = {
            ...limits,
            maxAllowedMultiplier: 1.0,
            matchedSkillIds: shadowAssembled.matchedSkillIds,
          };
          const shadowEval = await evalV2Fn(shadowAssembled);
          const shadowCombined = combineSkillDecision(
            ruleVerdict,
            shadowEval.verdict,
            richFeatures,
            shadowLimits,
            { matchedSkillIds: shadowAssembled.matchedSkillIds },
          );
          await conversationStore.insertConversation({
            decision_id: randomUUID(),
            signal_id: body.signalId,
            user_id: body.userId ?? '',
            subscription_id: body.subscriptionId ?? '',
            network: body.network,
            mode: 'shadow',
            experiment_round_id: `shadow-live-${candidateVersion}`,
            as_of_ms: asOfMs,
            trader_address: body.whaleAddress.trim().toLowerCase(),
            coin: richFeatures.signal.coin,
            asset_class: richFeatures.signal.assetClass,
            side: body.side,
            signal_action: body.action,
            risk_preference: body.riskPreference,
            model_name: shadowEval.verdict.model,
            assembler_version: shadowAssembled.assemblerVersion,
            questions_schema_version: shadowAssembled.questionsSchemaVersion,
            matched_skill_ids: shadowAssembled.matchedSkillIds,
            skill_versions: shadowAssembled.skillVersions,
            prompt_hash: shadowAssembled.promptHash,
            features_v2_json: JSON.stringify(richFeatures),
            assembled_prompt_input: shadowAssembled.input,
            questions_json: shadowAssembled.questionsJson,
            model_status: shadowEval.verdict.status,
            latency_ms: shadowEval.verdict.latencyMs,
            raw_response_json: shadowEval.verdict.rawResponseJson,
            raw_answers_json: shadowEval.verdict.rawAnswersJson,
            error_message: shadowEval.verdict.errorMessage ?? '',
            follow_probability: shadowEval.verdict.followEdgeProb,
            risk_score_1_to_5: shadowEval.verdict.riskScore1To5,
            raw_expected_multiplier: shadowCombined.rawExpectedMultiplier,
            final_action: shadowCombined.action,
            final_size_multiplier: shadowCombined.sizeMultiplier,
            is_boosted: shadowCombined.sizeMultiplier > 1 ? 1 : 0,
            decision_basis: shadowCombined.basis,
            hard_veto_reasons: ruleVerdict.vetoReasons,
            created_at_ms: nowFn(),
          });
        } catch (err) {
          app.log.warn(
            {
              candidateVersion,
              signalId: body.signalId,
              err: err instanceof Error ? err.message : String(err),
            },
            '异步前向 Shadow 候选评估失败（不影响线上活跃决策）',
          );
        }
      })();
    }

    return {
      decisionId: effectiveDecisionId,
      signalId: body.signalId,
      action: finalAction,
      sizeMultiplier: finalSizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer,
      shadowModel,
      evaluatedAt: inserted.createdAt,
      asOfMs,
      signalTimeMs,
      snapshotTime: snapshotResult.snapshotTime,
      features: featuresRecord,
      matchedSkillIds: assembled.matchedSkillIds,
      skillVersions: assembled.skillVersions,
      assemblerVersion: assembled.assemblerVersion,
      questionsSchemaVersion: assembled.questionsSchemaVersion,
      promptHash: assembled.promptHash,
      decisionBasis: finalBasis,
      isBoosted,
      richFeatures: featuresRecord,
      questionsJson: assembled.questionsJson,
    };
  };

  /** V2 主评估路由（Skill 路由 + Prompt Assembler + SKILL_DECISION_QUESTIONS + CH 37 列对话落盘） */
  app.post('/v1/decisions/evaluate', async (request) => {
    const startNs = process.hrtime.bigint();
    const body = parseWithSchema(EvaluateRequestSchema, request.body);
    return handleSkillEvaluate(body, startNs);
  });

  /** 既有评估路由（生产支持平滑切 V2，单测默认 100% 兼容 V1 路径） */
  app.post('/v1/evaluate', async (request) => {
    const startNs = process.hrtime.bigint();
    const body = parseWithSchema(EvaluateRequestSchema, request.body);
    return useV2OnLegacy ? handleSkillEvaluate(body, startNs) : handleBasicEvaluate(body, startNs);
  });

  /** 分页查询 PG 决策日志 */
  app.get('/v1/decisions', async (request) => {
    const query = parseWithSchema(DecisionLogQuerySchema, request.query ?? {});
    return repo.listDecisions(query);
  });

  /** 分页查询 ClickHouse echelonfi.model_decisions 完整 37 列模型对话记录 */
  app.get('/v1/decisions/conversations', async (request) => {
    const query = parseWithSchema(ModelConversationQuerySchema, request.query ?? {});
    if (!conversationStore) {
      return { items: [], total: 0 };
    }
    return conversationStore.listConversations(query);
  });

  /** 查询决策 Skill 模板列表 */
  app.get('/v1/skills', async (request) => {
    const query = parseWithSchema(PromptSkillQuerySchema, request.query ?? {});
    if (!skillsStore) {
      return { items: [], total: 0 };
    }
    const items = await skillsStore.listSkills(query);
    return { items, total: items.length };
  });

  /** 创建新版本决策 Skill（自动校验 DSL 白名单与匿名化安检门） */
  app.post('/v1/skills', async (request, reply) => {
    if (!skillsStore) {
      throw new AppError('INTERNAL_ERROR', 'Skill 仓库未初始化', 503);
    }
    const body = parseWithSchema(CreatePromptSkillRequestSchema, request.body);
    const created = await skillsStore.createSkill(body);
    reply.code(201);
    return created;
  });

  /** 切换指定 Skill 的活跃版本（POST 与 PUT 两种 REST 习惯均兼容） */
  const handleActivateSkill = async (request: { params: unknown; body: unknown }) => {
    if (!skillsStore) {
      throw new AppError('INTERNAL_ERROR', 'Skill 仓库未初始化', 503);
    }
    const { skillId } = request.params as { skillId: string };
    const body = parseWithSchema(ActivateSkillVersionRequestSchema, request.body);
    return skillsStore.activateSkillVersion(skillId, body.version);
  };
  app.post('/v1/skills/:skillId/activate', handleActivateSkill);
  app.put('/v1/skills/:skillId/active', handleActivateSkill);
}
