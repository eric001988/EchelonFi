import { GoogleGenAI, type Decisions } from '@google/genai';
import type {
  EvaluateRequest,
  MarketSnapshotDto,
  RuleLayerResult,
  ShadowModelResult,
} from '@echelonfi/contracts';

const MODEL_NAME = 'gemini-decision-2';

const POSITION_RATIO_TO_MULTIPLIER: Record<string, number> = {
  '0%': 0,
  '25%': 0.25,
  '50%': 0.5,
  '75%': 0.75,
  '100%': 1.0,
};

const DECISION_QUESTIONS: Decisions.CreateDecisionRequest['questions'] = {
  allow_conservative: {
    type: 'noul',
    instructions:
      'Should a conservative copy-trading profile (low drawdown tolerance, strict capital preservation) follow this whale entry signal? Answer true only if trend alignment, liquidity, funding rate, and macro/event risk are all benign.',
    criteria: {
      true_description:
        'High-conviction, low-risk trend-aligned setup with calm volatility and no imminent macro shock.',
      false_description:
        'Elevated volatility, extreme funding, counter-trend knife-catching, low liquidity, or imminent event risk.',
    },
  },
  allow_balanced: {
    type: 'noul',
    instructions:
      'Should a balanced copy-trading profile (moderate risk tolerance, standard position sizing) follow this whale entry signal?',
    criteria: {
      true_description:
        'Reasonable risk-reward with credible whale signal and manageable market/event risk.',
      false_description:
        'Asymmetric downside risk, unstable regime, severe crowding, or speculative event gamble.',
    },
  },
  allow_aggressive: {
    type: 'noul',
    instructions:
      'Should an aggressive copy-trading profile (high risk tolerance, momentum or tactical mean-reversion) follow this whale entry signal?',
    criteria: {
      true_description:
        'Actionable alpha signal or momentum/rebound opportunity even with elevated volatility.',
      false_description:
        'Uncontrolled liquidation cascade, illiquid trap, or pure binary macro gamble with negative expectancy.',
    },
  },
  risk_level: {
    type: 'score',
    instructions:
      'Rate the overall execution and market risk level of following this signal right now on a 5-tier scale from level 1 (lowest risk) to level 5 (extreme risk).',
    criteria: [
      'Level 1 (Very Low Risk): Calm market, benign funding, high-tier whale, clear liquidity and no event hazard.',
      'Level 2 (Low-Moderate Risk): Healthy trend or controlled pullback, normal funding and volatility.',
      'Level 3 (Moderate Risk): Mixed signals, moderate volatility, mild crowding, or minor event uncertainty.',
      'Level 4 (High Risk): Elevated 1h volatility, crowded funding, counter-trend attempt, or upcoming macro release.',
      'Level 5 (Extreme Risk): Flash crash/liquidation cascade, extreme funding/slippage, binary macro event, or severe instability.',
    ],
  },
  position_ratio: {
    type: 'choice',
    instructions:
      'Select the optimal suggested copy-trading position allocation ratio relative to the follower strategy max per-trade budget.',
    criteria: {
      '0%': 'Do not enter; skip signal completely due to unfavorable risk/reward.',
      '25%': 'Small probe size only due to elevated uncertainty or volatility.',
      '50%': 'Half size; acceptable setup with moderate caveats.',
      '75%': 'Standard high-conviction size in favorable conditions.',
      '100%': 'Full allocation; optimal trend alignment, high-tier whale, and benign market structure.',
    },
  },
  market_regime: {
    type: 'choice',
    instructions:
      'Classify the current short-term perpetual futures market regime based on the snapshot.',
    criteria: {
      uptrend: 'Constructive bullish directional momentum with orderly pullbacks and healthy participation.',
      downtrend: 'Sustained bearish directional pressure, breakdown below support, or distribution.',
      chop: 'Range-bound, low-conviction mean-reverting price action without clear directional breakout.',
      extreme: 'Dislocated market conditions, flash crash/spike, cascading liquidations, or acute event volatility.',
    },
  },
};

function sanitizeField(value: string): string {
  return value.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, 128);
}

function buildShadowInput(params: {
  request: EvaluateRequest;
  snapshot: MarketSnapshotDto | null;
  ruleLayer: RuleLayerResult;
}): string {
  const { request, snapshot, ruleLayer } = params;
  const sideLabel = request.side === 'buy' ? 'LONG' : 'SHORT';
  const coinLabel = sanitizeField(request.coin).toUpperCase();
  const signalIdLabel = sanitizeField(request.signalId);
  const whaleAddrLabel = sanitizeField(request.whaleAddress).toLowerCase();
  const snapshotLines = snapshot
    ? [
        `Mark Price: $${sanitizeField(snapshot.markPx)} | Mid: ${snapshot.midPx ? sanitizeField(snapshot.midPx) : 'N/A'} | Funding: ${sanitizeField(snapshot.fundingRate)}`,
        `Open Interest: ${sanitizeField(snapshot.openInterest)} | 24h Notional Volume: $${sanitizeField(snapshot.dayNtlVlm)}`,
        `1h Volatility: ${snapshot.volatility1h !== null && Number.isFinite(snapshot.volatility1h) ? snapshot.volatility1h : 'N/A'} | HL-CEX Spread(bps): ${snapshot.hlCexSpreadBps !== null && Number.isFinite(snapshot.hlCexSpreadBps) ? snapshot.hlCexSpreadBps : 'N/A'} | Regime: ${sanitizeField(snapshot.regime)}`,
      ]
    : ['Market Snapshot unavailable (intel-service fallback mode)'];

  return [
    '=== WHALE ENTRY SIGNAL ===',
    `SignalId: ${signalIdLabel} | Network: ${request.network}`,
    `Trader: ${whaleAddrLabel} | Tier: ${request.whaleTier} | Status: ${request.whaleStatus}`,
    `Action: ${request.action.toUpperCase()} ${sideLabel} ${coinLabel}-PERP | EntryPx: ${sanitizeField(request.whalePx)} | Size: ${sanitizeField(request.whaleSz)} | Leverage: ${request.whaleLeverage ?? 'unknown'}x`,
    `Follower Risk Preference: ${request.riskPreference}`,
    '=== MARKET SNAPSHOT ===',
    ...snapshotLines,
    '=== RULE LAYER PRE-CHECK ===',
    `Passed: ${ruleLayer.passed} | HardVeto: ${ruleLayer.hardVeto} | BaseScore: ${ruleLayer.baseScore}/100 | BaseMultiplier: ${ruleLayer.baseSizeMultiplier}`,
    ...(ruleLayer.vetoReason ? [`VetoReason: ${sanitizeField(ruleLayer.vetoReason)}`] : []),
  ].join('\n');
}

function parseShadowAnswers(
  resp: Decisions.CreateDecisionResponse,
  riskPreference: EvaluateRequest['riskPreference'],
  latencyMs: number,
): ShadowModelResult {
  const answers = resp.answers;
  if (!answers) {
    throw new Error('gemini-decision-2 响应缺少 answers 字段');
  }

  const prefKey = `allow_${riskPreference}`;
  const prefAns = answers[prefKey] ?? answers.allow_balanced;
  const followProbability =
    prefAns && prefAns.type === 'noul' ? Number(prefAns.noul) : null;

  const riskAns = answers.risk_level;
  const riskScore1To5 =
    riskAns && riskAns.type === 'score'
      ? Math.max(1, Math.min(5, Math.round(riskAns.score + 1)))
      : null;

  const ratioAns = answers.position_ratio;
  const suggestedSizeMultiplier =
    ratioAns && ratioAns.type === 'choice'
      ? (POSITION_RATIO_TO_MULTIPLIER[ratioAns.choice] ?? null)
      : null;

  const regimeAns = answers.market_regime;
  const marketRegime =
    regimeAns && regimeAns.type === 'choice' ? regimeAns.choice : null;

  return {
    executed: true,
    timedOut: false,
    latencyMs: Number(latencyMs.toFixed(2)),
    model: MODEL_NAME,
    followProbability,
    riskScore1To5,
    suggestedSizeMultiplier,
    marketRegime,
    errorMessage: null,
  };
}

/**
 * Gemini Decisions API（gemini-decision-2）影子调用客户端
 */
export class GeminiShadowClient {
  private readonly ai: GoogleGenAI | null;
  private readonly apiKey: string | null;

  constructor(apiKey: string | null) {
    this.apiKey = apiKey;
    this.ai = apiKey
      ? new GoogleGenAI({
          apiKey,
          httpOptions: { apiVersion: 'v1beta' },
        })
      : null;
  }

  private redactError(msg: string): string {
    let redacted = msg;
    if (this.apiKey) {
      redacted = redacted.split(this.apiKey).join('***');
    }
    redacted = redacted.replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***');
    redacted = redacted.replace(/([?&]key=)[^&\s]+/gi, '$1***');
    return redacted;
  }

  /**
   * 影子评估：使用 Promise.race 进行严格超时控制，超时或出错时平滑降级到规则层默认策略
   */
  async evaluateShadow(params: {
    request: EvaluateRequest;
    snapshot: MarketSnapshotDto | null;
    ruleLayer: RuleLayerResult;
    timeoutMs: number;
  }): Promise<ShadowModelResult> {
    const startNs = process.hrtime.bigint();

    if (!this.ai) {
      return {
        executed: false,
        timedOut: false,
        latencyMs: 0,
        model: MODEL_NAME,
        followProbability: null,
        riskScore1To5: null,
        suggestedSizeMultiplier: null,
        marketRegime: null,
        errorMessage: '未配置 GEMINI_API_KEY，已降级为纯规则层',
      };
    }

    const input = buildShadowInput(params);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const apiPromise = (async (): Promise<
      { ok: true; resp: Decisions.CreateDecisionResponse } | { ok: false; error: string }
    > => {
      try {
        const req: Decisions.CreateDecisionRequest & { api_version?: string } = {
          model: MODEL_NAME,
          api_version: 'v1beta',
          input,
          questions: DECISION_QUESTIONS,
        };
        const resp = await this.ai!.decisions.create(req, {
          fetch_options: { signal: controller.signal },
        });
        return { ok: true, resp };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })();

    const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('TIMEOUT');
      }, params.timeoutMs);
    });

    const raceResult = await Promise.race([apiPromise, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
    }

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    if (raceResult === 'TIMEOUT') {
      return {
        executed: true,
        timedOut: true,
        latencyMs: Number(latencyMs.toFixed(2)),
        model: MODEL_NAME,
        followProbability: null,
        riskScore1To5: null,
        suggestedSizeMultiplier: null,
        marketRegime: null,
        errorMessage: `超过 ${params.timeoutMs}ms 预算，已平滑降级规则默认策略`,
      };
    }

    if (!raceResult.ok) {
      return {
        executed: true,
        timedOut: false,
        latencyMs: Number(latencyMs.toFixed(2)),
        model: MODEL_NAME,
        followProbability: null,
        riskScore1To5: null,
        suggestedSizeMultiplier: null,
        marketRegime: null,
        errorMessage: `SDK 调用失败: ${this.redactError(raceResult.error)}`,
      };
    }

    try {
      return parseShadowAnswers(raceResult.resp, params.request.riskPreference, latencyMs);
    } catch (err) {
      return {
        executed: true,
        timedOut: false,
        latencyMs: Number(latencyMs.toFixed(2)),
        model: MODEL_NAME,
        followProbability: null,
        riskScore1To5: null,
        suggestedSizeMultiplier: null,
        marketRegime: null,
        errorMessage: this.redactError(err instanceof Error ? err.message : String(err)),
      };
    }
  }
}
