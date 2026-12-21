/**
 * 幂等脚本：
 * 1. 动态加载 PG data_center.slice_universe_coins 全量 371+ Ticker，校验 ARENA_FUSION_SKILLS_V31 零泄露；
 * 2. 幂等写入 PG decision.prompt_skills (version='v3.1.0-arena-fusion', status='validation', parent_version='v3.0.0-arena-fusion')，
 *    严禁改动现有 v2.0.0 active 版本与 sealed_holdout 物理唯一锁；
 * 3. 在严格前向窗口 [2026-12-19T09:00:00Z, now]（与已消耗 Holdout 20d 零毫秒重叠）内，
 *    从本地 ClickHouse 只读账户抓取真实活跃交易者开/加仓信号，用真实 gemini-decision-2 (maxMult=1.0)
 *    执行首轮前向 Shadow 观察采样并落盘 37 列 model_decisions + 21 列 model_decision_outcomes (mode='shadow')。
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ARENA_FUSION_MAX_MATCHED_SKILLS,
  ARENA_FUSION_SKILLS_V31,
  ARENA_FUSION_V31_VERSION,
  ARENA_FUSION_VERSION,
  assembleDecisionPromptV3Fusion,
  buildDecisionFeaturesV2,
  combineDecisionV2,
  createDecisionsApi,
  DECISION_QUESTIONS_V31_FUSION,
  evaluateHardVetoV2,
  evaluateWithModelV2,
  matchDecisionSkills,
  MODEL_NAME,
  scanAnonymizationLeaks,
  SIZING_FORMULA_PARAMS_V2,
  validateTriggerDsl,
} from '@echelonfi/decision-core';
import {
  createClickHouseClient,
  createPgPool,
  getOptionalEnv,
  getServiceInfraConfig,
  loadEnvFile,
} from '@echelonfi/service-kit';
import {
  buildModelDecisionOutcomeRow,
  ChDatasetLoader,
  ClickHouseDecisionAuditWriter,
  type ModelDecisionRow,
} from '../services/ai-research-service/src/lab-exports.js';
import { aggregateWhaleFills } from '../services/ai-research-service/src/copy-preview-simulator.js';

const SHADOW_START_MS = 1797670800000; // 2026-12-19T09:00:00.000Z (严格零重叠于 Sealed Holdout)
const MAX_SHADOW_SIGNALS = 20;
const EXPERIMENT_ROUND_ID = 'shadow-forward-v310-init';

async function main(): Promise<void> {
  loadEnvFile(path.resolve('/Users/qwusr/Documents/EchelonFi/env'));
  const infra = getServiceInfraConfig();
  const geminiApiKey = getOptionalEnv('GEMINI_API_KEY') ?? getOptionalEnv('gemini_api_key') ?? null;
  if (!geminiApiKey) {
    throw new Error('缺少 GEMINI_API_KEY，无法执行真实 gemini-decision-2 前向 Shadow 采样');
  }

  const pgPool = createPgPool({ schema: 'decision' });
  const chRo = createClickHouseClient({
    mode: 'ro',
    username: 'echelon_research_ro',
    password: infra.clickhouse.roPassword,
    requestTimeoutMs: 30_000,
  });
  const chRw = createClickHouseClient({
    mode: 'rw',
    requestTimeoutMs: 30_000,
  });

  try {
    // 1. 加载动态 371+ Ticker 词表，校验全部 8 套 v3.1.0 Skill DSL 与匿名化零泄露
    const tickerRes = await pgPool.query<{ coin: string }>(
      `SELECT DISTINCT coin FROM data_center.slice_universe_coins WHERE network = 'mainnet' AND is_active = TRUE`,
    );
    const dynamicTickers = tickerRes.rows.map((r) => r.coin);
    console.log(`[v3.1] 已加载 PG 动态词表 ${dynamicTickers.length} 个在交易永续`);

    for (const s of ARENA_FUSION_SKILLS_V31) {
      const dslErrs = validateTriggerDsl(s.triggerDsl);
      if (dslErrs.length > 0) {
        throw new Error(`Skill ${s.skillId} DSL 非法: ${dslErrs.join('; ')}`);
      }
      const leaks = scanAnonymizationLeaks(`${s.promptBlockEn}\n${s.counterExamplesEn}`, {
        dynamicTickers,
      });
      if (leaks.length > 0) {
        throw new Error(`Skill ${s.skillId} 存在匿名化泄露: ${JSON.stringify(leaks)}`);
      }
    }

    // 2. 幂等注册 v3.1.0-arena-fusion (status='validation') 至 PG decision.prompt_skills
    let insertedSkills = 0;
    for (const s of ARENA_FUSION_SKILLS_V31) {
      const res = await pgPool.query(
        `INSERT INTO decision.prompt_skills (
          skill_id, version, name, category, status, priority, trigger_dsl,
          prompt_block_en, counter_examples_en, incompatible_skills, max_tokens,
          parent_version, change_notes
        ) VALUES ($1, $2, $3, $4, 'validation', $5, $6::jsonb, $7, $8, $9::text[], $10, $11, $12)
        ON CONFLICT (skill_id, version) DO NOTHING`,
        [
          s.skillId,
          ARENA_FUSION_V31_VERSION,
          s.name,
          s.category,
          s.priority,
          JSON.stringify(s.triggerDsl),
          s.promptBlockEn,
          s.counterExamplesEn,
          [...s.incompatibleSkills],
          s.maxTokens,
          ARENA_FUSION_VERSION,
          '2026-12-21 v3.1.0 外科手术精修：根治 chop-whipsaw-filter 滞后 4h ADX<18 错杀强顺势启动浪，保留 5 大验真正向 Skill，实盘默认锁死 1.0x',
        ],
      );
      insertedSkills += res.rowCount ?? 0;
    }
    const activeCheck = await pgPool.query<{ version: string; cnt: string }>(
      `SELECT version, count(*)::text AS cnt FROM decision.prompt_skills WHERE status = 'active' GROUP BY version`,
    );
    console.log(
      `[v3.1] PG 注册完成: 新写入=${insertedSkills} / 8 | 当前线上 active=${JSON.stringify(activeCheck.rows)}`,
    );

    // 3. 检查是否已有前向 Shadow 样本（幂等防重复跑爆配额）
    const existingRes = await chRo.query({
      query: `
        SELECT signal_id
        FROM echelonfi.model_decisions
        WHERE mode = 'shadow' AND assembler_version = {ver:String} AND as_of_ms >= {sinceMs:Int64}
      `,
      query_params: { ver: ARENA_FUSION_V31_VERSION, sinceMs: SHADOW_START_MS },
      format: 'JSONEachRow',
    });
    const existingSignals = new Set(
      (await existingRes.json<{ signal_id: string }>()).map((r) => r.signal_id),
    );
    console.log(`[v3.1] CH 已存在前向 Shadow 样本: ${existingSignals.size} 条`);

    // 4. 在严格前向窗口内选取 6 位活跃交易者（优先真实非高频成交样本）
    const nowMs = Date.now();
    const traderRes = await chRo.query({
      query: `
        SELECT lower(trader_address) AS addr, count() AS fills, uniqExact(coin) AS coins
        FROM echelonfi.hl_trader_fills
        WHERE fill_time_ms >= {sinceMs:Int64} AND fill_time_ms <= {nowMs:Int64}
        GROUP BY addr
        HAVING fills >= 4 AND fills <= 1200
        ORDER BY coins DESC, fills DESC
        LIMIT 8
      `,
      query_params: { sinceMs: SHADOW_START_MS, nowMs },
      format: 'JSONEachRow',
    });
    const candidateAddrs = (
      await traderRes.json<{ addr: string; fills: string; coins: string }>()
    ).map((r) => r.addr as `0x${string}`);
    console.log(`[v3.1] 前向窗口活跃交易者 (${candidateAddrs.length} 位):`, candidateAddrs);
    if (candidateAddrs.length === 0) {
      console.log('[v3.1] 前向窗口暂无符合条件的交易者成交，跳过首轮采样');
      return;
    }

    const loader = new ChDatasetLoader({
      url: infra.clickhouse.url,
      database: infra.clickhouse.database,
      username: 'echelon_research_ro',
      password: infra.clickhouse.roPassword,
      network: 'mainnet',
      pgPool,
    });
    const dataset = await loader.loadDataset({
      whaleAddresses: candidateAddrs,
      startTimeMs: SHADOW_START_MS,
      endTimeMs: nowMs,
    });

    // 汇总全部开/加仓候选信号（每个交易者均匀抽取最多 10 笔，总计 <= MAX_SHADOW_SIGNALS）
    const candidateSignals: Array<{
      signalId: string;
      whale: `0x${string}`;
      coin: string;
      side: 'buy' | 'sell';
      action: 'open' | 'add';
      px: number;
      sz: number;
      timeMs: number;
      prev: number;
      oid: string | number | null;
      twapId: string | number | null;
      dir: string | null;
      isFlip: boolean;
    }> = [];

    for (const addr of candidateAddrs) {
      const fills = aggregateWhaleFills(dataset.rawFills, addr, 0);
      const runningPos = new Map<string, number>();
      let perTraderPicked = 0;
      for (const ev of fills) {
        const posKey = `${ev.whaleAddress}:${ev.coin}`;
        const prev = ev.startPosition ?? runningPos.get(posKey) ?? 0;
        const signedDelta = ev.side === 'B' ? ev.sz : -ev.sz;
        const next = prev + signedDelta;
        runningPos.set(posKey, Math.abs(next) < 1e-10 ? 0 : next);

        if (ev.timeMs < SHADOW_START_MS || ev.timeMs > nowMs) continue;
        const isSameDir =
          prev === 0 || (prev > 0 && signedDelta > 0) || (prev < 0 && signedDelta < 0);
        const isFlip = !isSameDir && Math.abs(signedDelta) > Math.abs(prev) * 1.001;
        if (!isSameDir && !isFlip) continue;
        const signalId = `shadow-${addr.slice(2, 10)}-${ev.coin}-${ev.tid ?? ev.timeMs}`;
        if (existingSignals.has(signalId)) continue;
        if (perTraderPicked >= 8) break;
        candidateSignals.push({
          signalId,
          whale: addr,
          coin: ev.coin,
          side: ev.side === 'B' ? 'buy' : 'sell',
          action: prev === 0 || isFlip ? 'open' : 'add',
          px: ev.px,
          sz: ev.sz,
          timeMs: ev.timeMs,
          prev,
          oid: ev.oid ?? null,
          twapId: ev.twapId ?? null,
          dir: ev.dir ?? null,
          isFlip,
        });
        perTraderPicked += 1;
      }
      if (candidateSignals.length >= MAX_SHADOW_SIGNALS) break;
    }

    const picked = candidateSignals.slice(0, MAX_SHADOW_SIGNALS);
    console.log(`[v3.1] 计划执行前向 Shadow 真实评估: ${picked.length} 笔信号 (maxMult=1.0)`);
    if (picked.length === 0) {
      console.log('[v3.1] 无待新增的前向 Shadow 信号');
      return;
    }

    const api = createDecisionsApi(geminiApiKey);
    const auditWriter = new ClickHouseDecisionAuditWriter(chRw);

    const decisionRows: ModelDecisionRow[] = [];
    const outcomeRows: ReturnType<typeof buildModelDecisionOutcomeRow>[] = [];
    let realCalls = 0;
    const cacheHits = 0;
    let leakCount = 0;
    const skillCounts = new Map<string, number>();

    for (const sig of picked) {
      const featuresV2 = await buildDecisionFeaturesV2(
        dataset.pitSource,
        {
          whale: sig.whale,
          coin: sig.coin,
          side: sig.side,
          action: sig.action,
          whalePx: sig.px,
          whaleSz: sig.sz,
          asOfMs: sig.timeMs,
          startPosition: sig.prev,
          oid: sig.oid,
          twapId: sig.twapId,
          dir: sig.dir,
          isFlip: sig.isFlip,
        },
        {
          riskPreference: 'balanced',
          totalMarginUtilizationPct: 0.1,
          sameDirectionExposurePct: 0.05,
          sameAssetExistingExposurePct: 0,
          openPositionsCount: 1,
          dailyPnlPct: 0,
          dailyMaxLossPct: 0.1,
          distanceToDailyCircuitBreakerPct: 1,
          userMaxAllowedMultiplier: 1.0,
        },
      );

      const matchResult = matchDecisionSkills(
        featuresV2,
        ARENA_FUSION_SKILLS_V31,
        ARENA_FUSION_MAX_MATCHED_SKILLS,
      );
      const assembled = assembleDecisionPromptV3Fusion(featuresV2, matchResult, {
        dynamicTickers: dataset.universeTickers,
        assemblerVersion: ARENA_FUSION_V31_VERSION,
        questions: DECISION_QUESTIONS_V31_FUSION,
        questionsSchemaVersion: ARENA_FUSION_V31_VERSION,
      });

      const leaks = scanAnonymizationLeaks(assembled.promptInput, {
        dynamicTickers: dataset.universeTickers,
        signalCoin: sig.coin,
        signalWhalePx: sig.px,
      });
      if (leaks.length > 0) {
        leakCount += leaks.length;
        throw new Error(`Shadow prompt 检测到匿名化泄露 (${sig.signalId}): ${JSON.stringify(leaks)}`);
      }

      for (const sid of assembled.matchedSkillIds) {
        skillCounts.set(sid, (skillCounts.get(sid) ?? 0) + 1);
      }

      const limits = {
        riskPreference: 'balanced' as const,
        maxAllowedMultiplier: 1.0,
        matchedSkillIds: assembled.matchedSkillIds,
      };
      const hardVeto = evaluateHardVetoV2(featuresV2, limits);

      let modelVerdict;
      if (hardVeto.hardVeto) {
        modelVerdict = {
          status: 'error' as const,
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
      } else {
        // 严格遵守科研红线：实盘 / 前向 Shadow 严禁跨信号命中缓存，每一笔均真实调用 gemini-decision-2
        modelVerdict = await evaluateWithModelV2(api, assembled);
        realCalls += 1;
      }

      const combined = combineDecisionV2(hardVeto, modelVerdict, featuresV2, limits, {
        matchedSkillIds: assembled.matchedSkillIds,
      });
      const decisionId = randomUUID();
      const row: ModelDecisionRow = {
        decision_id: decisionId,
        signal_id: sig.signalId,
        user_id: 'shadow-observer',
        subscription_id: 'shadow-v310',
        network: 'mainnet',
        mode: 'shadow',
        experiment_round_id: EXPERIMENT_ROUND_ID,
        as_of_ms: sig.timeMs,
        trader_address: sig.whale,
        coin: featuresV2.signal.coin,
        asset_class: featuresV2.signal.assetClass,
        side: sig.side,
        signal_action: sig.action,
        risk_preference: 'balanced',
        model_name: modelVerdict.model,
        assembler_version: assembled.assemblerVersion,
        questions_schema_version: assembled.questionsSchemaVersion,
        matched_skill_ids: assembled.matchedSkillIds,
        skill_versions: assembled.skillVersions,
        prompt_hash: assembled.promptHash,
        features_v2_json: JSON.stringify(featuresV2),
        assembled_prompt_input: assembled.input,
        questions_json: assembled.questionsJson,
        model_status: hardVeto.hardVeto ? 'skipped_hard_veto' : modelVerdict.status,
        latency_ms: modelVerdict.latencyMs,
        raw_response_json: modelVerdict.rawResponseJson,
        raw_answers_json: modelVerdict.rawAnswersJson,
        error_message: modelVerdict.errorMessage ?? '',
        follow_probability: modelVerdict.followEdgeProb,
        risk_score_1_to_5: modelVerdict.riskScore1To5,
        raw_expected_multiplier: combined.rawExpectedMultiplier,
        final_action: combined.action,
        final_size_multiplier: combined.sizeMultiplier,
        is_boosted: combined.sizeMultiplier > 1 ? 1 : 0,
        decision_basis: combined.basis,
        hard_veto_reasons: hardVeto.vetoReasons,
        created_at_ms: Date.now(),
      };
      decisionRows.push(row);

      const coinBars1h = dataset.candles1hForSim.get(sig.coin) ?? [];
      outcomeRows.push(
        buildModelDecisionOutcomeRow({
          decision: row,
          entryPx: sig.px,
          candles1h: coinBars1h,
          outcomeNowMs: nowMs,
        }),
      );
    }

    await auditWriter.writeDecisions(decisionRows);
    await auditWriter.writeOutcomes(outcomeRows);

    const actionDist = decisionRows.reduce(
      (acc, r) => {
        acc[r.final_action] = (acc[r.final_action] ?? 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );

    console.log(
      JSON.stringify(
        {
          status: 'ok',
          version: ARENA_FUSION_V31_VERSION,
          shadowStartIso: new Date(SHADOW_START_MS).toISOString(),
          persistedDecisions: decisionRows.length,
          persistedOutcomes: outcomeRows.length,
          realGeminiCalls: realCalls,
          cacheHits,
          leakCount,
          actionDist,
          skillCounts: Object.fromEntries(skillCounts.entries()),
          frozenFormulaCheck: SIZING_FORMULA_PARAMS_V2,
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.allSettled([pgPool.end(), chRo.close(), chRw.close()]);
  }
}

main().catch((err) => {
  console.error('[v3.1] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
