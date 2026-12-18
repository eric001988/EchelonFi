import type { Decisions } from '@google/genai';

export type PositionRatioOption = '0%' | '25%' | '50%' | '75%' | '100%';
export type MarketRegimeOption = 'uptrend' | 'downtrend' | 'chop' | 'extreme';

export interface TradingScenario {
  id: string;
  label: string;
  expectedProfile: string;
  input: string;
}

export interface NoulParsedAnswer {
  noul: number;
  confidence: number;
  decision: boolean;
}

export interface ScoreParsedAnswer {
  rawScore0Based: number;
  riskLevel1To5: number;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ChoiceParsedAnswer<T extends string> {
  choice: T;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ParsedDecisionResult {
  allow_conservative: NoulParsedAnswer;
  allow_balanced: NoulParsedAnswer;
  allow_aggressive: NoulParsedAnswer;
  risk_level: ScoreParsedAnswer;
  position_ratio: ChoiceParsedAnswer<PositionRatioOption>;
  market_regime: ChoiceParsedAnswer<MarketRegimeOption>;
}

export type TransportMode = 'sdk' | 'rest';

export interface DecisionCallOutcome {
  ok: boolean;
  transport: TransportMode;
  latencyMs: number;
  scenarioId: string;
  scenarioLabel: string;
  parsed?: ParsedDecisionResult;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  error?: string;
}

export interface TimeoutGuardedDecision {
  fallbackUsed: boolean;
  timedOut: boolean;
  timeoutMs: number;
  elapsedMs: number;
  transport: TransportMode | 'rule_fallback';
  decision: ParsedDecisionResult;
  reason?: string;
}

export interface RestDecisionRequestBody {
  model: string;
  input: string;
  questions: Decisions.CreateDecisionRequest['questions'];
}

export type RestDecisionResponseBody = Decisions.CreateDecisionResponse;
