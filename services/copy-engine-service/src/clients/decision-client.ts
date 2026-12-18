import {
  EvaluateRequestSchema,
  EvaluateResponseSchema,
  type EvaluateRequest,
  type EvaluateResponse,
} from '@echelonfi/contracts';

export interface DecisionOutcome {
  called: boolean;
  degraded: boolean;
  action: 'follow' | 'reduce' | 'skip';
  sizeMultiplier: number;
  riskLevel: number;
  reason: string;
  latencyMs: number;
  raw?: EvaluateResponse;
}

export interface DecisionLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface DecisionEvaluator {
  /**
   * 评估开仓/加仓信号（硬性底线：绝不允许传入 reduce/close/flip-close）
   */
  evaluateOpenOrAdd(
    request: Omit<EvaluateRequest, 'action'> & { action: 'open' | 'add' },
  ): Promise<DecisionOutcome>;
}

/**
 * decision-service /v1/evaluate HTTP 客户端
 * 硬性底线：仅限 open / add 调用，超时或不可用时自动降级放行（sizeMultiplier = 1.0）并记日志
 */
export class HttpDecisionClient implements DecisionEvaluator {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly logger: DecisionLogger;

  constructor(options: {
    baseUrl: string;
    timeoutMs: number;
    logger?: DecisionLogger;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs;
    this.logger = options.logger ?? {
      warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
    };
  }

  async evaluateOpenOrAdd(
    request: Omit<EvaluateRequest, 'action'> & { action: 'open' | 'add' },
  ): Promise<DecisionOutcome> {
    // 运行时硬性底线守卫：防止任何绕过类型系统的减仓/平仓调用
    if (request.action !== 'open' && request.action !== 'add') {
      throw new Error(`硬性底线违规：禁止对 ${String(request.action)} 调用 decision-service`);
    }

    const startedAt = Date.now();
    const validatedBody = EvaluateRequestSchema.parse(request);

    try {
      const response = await fetch(`${this.baseUrl}/v1/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validatedBody),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      const latencyMs = Date.now() - startedAt;

      if (!response.ok) {
        this.logger.warn(
          {
            signalId: request.signalId,
            coin: request.coin,
            action: request.action,
            status: response.status,
            latencyMs,
          },
          'decision-service 返回非 2xx，降级放行',
        );
        return {
          called: true,
          degraded: true,
          action: 'follow',
          sizeMultiplier: 1.0,
          riskLevel: 3,
          reason: `decision_http_${response.status}_degraded_bypass`,
          latencyMs,
        };
      }

      const json: unknown = await response.json();
      const parsed = EvaluateResponseSchema.parse(json);
      // 权限边界：决策结果只能缩仓或跳过，绝不允许放大仓位
      const safeMultiplier = Math.min(1, Math.max(0, parsed.sizeMultiplier));

      return {
        called: true,
        degraded: parsed.degradedToRuleLayer,
        action: parsed.action,
        sizeMultiplier: safeMultiplier,
        riskLevel: parsed.riskLevel,
        reason: parsed.reason,
        latencyMs: parsed.latencyMs ?? latencyMs,
        raw: parsed,
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        {
          signalId: request.signalId,
          coin: request.coin,
          action: request.action,
          latencyMs,
          error: errMsg,
        },
        'decision-service 请求超时或不可用，降级放行',
      );
      return {
        called: true,
        degraded: true,
        action: 'follow',
        sizeMultiplier: 1.0,
        riskLevel: 3,
        reason: `decision_unavailable_degraded_bypass: ${errMsg}`,
        latencyMs,
      };
    }
  }
}
