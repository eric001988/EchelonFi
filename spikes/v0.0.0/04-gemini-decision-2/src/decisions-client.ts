import { GoogleGenAI, type Decisions } from '@google/genai';
import { DECISION_QUESTIONS } from './scenarios.js';
import type {
  ChoiceParsedAnswer,
  DecisionCallOutcome,
  MarketRegimeOption,
  NoulParsedAnswer,
  ParsedDecisionResult,
  PositionRatioOption,
  RestDecisionRequestBody,
  RestDecisionResponseBody,
  TimeoutGuardedDecision,
  TradingScenario,
  TransportMode,
} from './types.js';

const MODEL_NAME = 'gemini-decision-2';
const REST_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';

const POSITION_RATIO_SET = new Set<string>(['0%', '25%', '50%', '75%', '100%']);
const MARKET_REGIME_SET = new Set<string>(['uptrend', 'downtrend', 'chop', 'extreme']);

export const RULE_FALLBACK_DECISION: ParsedDecisionResult = {
  allow_conservative: { noul: 0, confidence: 1, decision: false },
  allow_balanced: { noul: 0, confidence: 1, decision: false },
  allow_aggressive: { noul: 0, confidence: 1, decision: false },
  risk_level: {
    rawScore0Based: 4,
    riskLevel1To5: 5,
    confidence: 1,
    probabilities: { '0': 0, '1': 0, '2': 0, '3': 0, '4': 1 },
  },
  position_ratio: {
    choice: '0%',
    confidence: 1,
    probabilities: { '0%': 1, '25%': 0, '50%': 0, '75%': 0, '100%': 0 },
  },
  market_regime: {
    choice: 'extreme',
    confidence: 1,
    probabilities: { uptrend: 0, downtrend: 0, chop: 0, extreme: 1 },
  },
};

function requireNoul(answers: NonNullable<Decisions.CreateDecisionResponse['answers']>, key: string): NoulParsedAnswer {
  const ans = answers[key];
  if (!ans || ans.type !== 'noul') {
    throw new Error(`Missing or invalid noul answer for "${key}"`);
  }
  return {
    noul: ans.noul,
    confidence: ans.confidence,
    decision: ans.noul >= 0.5,
  };
}

function requireScore(answers: NonNullable<Decisions.CreateDecisionResponse['answers']>, key: string): ParsedDecisionResult['risk_level'] {
  const ans = answers[key];
  if (!ans || ans.type !== 'score') {
    throw new Error(`Missing or invalid score answer for "${key}"`);
  }
  return {
    rawScore0Based: ans.score,
    riskLevel1To5: ans.score + 1,
    confidence: ans.confidence,
    probabilities: ans.probabilities,
  };
}

function requireChoice<T extends string>(
  answers: NonNullable<Decisions.CreateDecisionResponse['answers']>,
  key: string,
  allowed: Set<string>,
): ChoiceParsedAnswer<T> {
  const ans = answers[key];
  if (!ans || ans.type !== 'choice' || !allowed.has(ans.choice)) {
    throw new Error(`Missing or invalid choice answer for "${key}" (got ${ans?.type === 'choice' ? ans.choice : ans?.type ?? 'undefined'})`);
  }
  return {
    choice: ans.choice as T,
    confidence: ans.confidence,
    probabilities: ans.probabilities,
  };
}

export function parseDecisionResponse(resp: Decisions.CreateDecisionResponse): ParsedDecisionResult {
  const answers = resp.answers;
  if (!answers) {
    throw new Error('Decision response missing answers map');
  }
  return {
    allow_conservative: requireNoul(answers, 'allow_conservative'),
    allow_balanced: requireNoul(answers, 'allow_balanced'),
    allow_aggressive: requireNoul(answers, 'allow_aggressive'),
    risk_level: requireScore(answers, 'risk_level'),
    position_ratio: requireChoice<PositionRatioOption>(answers, 'position_ratio', POSITION_RATIO_SET),
    market_regime: requireChoice<MarketRegimeOption>(answers, 'market_regime', MARKET_REGIME_SET),
  };
}

export class DecisionsClient {
  private readonly ai: GoogleGenAI;
  private readonly apiKey: string;
  private readonly sdkSupportsDecisions: boolean;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
    this.ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });
    const maybeDecisions = (this.ai as unknown as { decisions?: { create?: unknown } }).decisions;
    this.sdkSupportsDecisions = typeof maybeDecisions?.create === 'function';
  }

  public getPreferredTransport(): TransportMode {
    return this.sdkSupportsDecisions ? 'sdk' : 'rest';
  }

  private async callViaSdk(input: string, signal?: AbortSignal): Promise<Decisions.CreateDecisionResponse> {
    const requestParams: Decisions.CreateDecisionRequest & { api_version?: string } = {
      model: MODEL_NAME,
      api_version: 'v1beta',
      input,
      questions: DECISION_QUESTIONS,
    };
    const options = signal ? { fetch_options: { signal } } : undefined;
    return this.ai.decisions.create(requestParams, options);
  }

  private async callViaRest(input: string, signal?: AbortSignal): Promise<RestDecisionResponseBody> {
    const body: RestDecisionRequestBody = {
      model: MODEL_NAME,
      input,
      questions: DECISION_QUESTIONS,
    };
    const response = await fetch(REST_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`REST HTTP ${response.status}: ${errorText.slice(0, 300)}`);
    }
    return (await response.json()) as RestDecisionResponseBody;
  }

  public async evaluate(scenario: TradingScenario, forceTransport?: TransportMode, signal?: AbortSignal): Promise<DecisionCallOutcome> {
    const transport: TransportMode = forceTransport ?? this.getPreferredTransport();
    const startNs = process.hrtime.bigint();

    try {
      const raw = transport === 'sdk'
        ? await this.callViaSdk(scenario.input, signal)
        : await this.callViaRest(scenario.input, signal);
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const parsed = parseDecisionResponse(raw);

      const outcome: DecisionCallOutcome = {
        ok: true,
        transport,
        latencyMs,
        scenarioId: scenario.id,
        scenarioLabel: scenario.label,
        parsed,
      };
      if (raw.usage?.total_input_tokens !== undefined) {
        outcome.inputTokens = raw.usage.total_input_tokens;
      }
      if (raw.usage?.total_output_tokens !== undefined) {
        outcome.outputTokens = raw.usage.total_output_tokens;
      }
      if (raw.usage?.total_cached_tokens !== undefined) {
        outcome.cachedTokens = raw.usage.total_cached_tokens;
      }
      return outcome;
    } catch (err) {
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        transport,
        latencyMs,
        scenarioId: scenario.id,
        scenarioLabel: scenario.label,
        error: message,
      };
    }
  }

  public async evaluateWithTimeout(scenario: TradingScenario, timeoutMs: number): Promise<TimeoutGuardedDecision> {
    const controller = new AbortController();
    const startNs = process.hrtime.bigint();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const apiPromise = this.evaluate(scenario, undefined, controller.signal);
    const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('TIMEOUT');
      }, timeoutMs);
    });

    const raceResult = await Promise.race([apiPromise, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
    }
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    if (raceResult === 'TIMEOUT') {
      return {
        fallbackUsed: true,
        timedOut: true,
        timeoutMs,
        elapsedMs,
        transport: 'rule_fallback',
        decision: RULE_FALLBACK_DECISION,
        reason: `Exceeded ${timeoutMs}ms budget; smoothly degraded to rule-layer defaults`,
      };
    }

    if (!raceResult.ok || !raceResult.parsed) {
      return {
        fallbackUsed: true,
        timedOut: false,
        timeoutMs,
        elapsedMs,
        transport: 'rule_fallback',
        decision: RULE_FALLBACK_DECISION,
        reason: `API error (${raceResult.error ?? 'unknown'}); smoothly degraded to rule-layer defaults`,
      };
    }

    return {
      fallbackUsed: false,
      timedOut: false,
      timeoutMs,
      elapsedMs,
      transport: raceResult.transport,
      decision: raceResult.parsed,
    };
  }
}
