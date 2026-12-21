import { z } from 'zod';
import {
  EvaluateRequestSchema,
  EvaluateResponseSchema,
  ShadowModelResultSchema,
  type EvaluateRequest,
  type EvaluateResponse,
} from '@echelonfi/contracts';
import { MAX_DECISION_SIZE_MULTIPLIER } from '../domain/sizing.js';

const ClientEvaluateResponseSchema = EvaluateResponseSchema.extend({
  sizeMultiplier: z.number().min(0).max(MAX_DECISION_SIZE_MULTIPLIER),
  shadowModel: ShadowModelResultSchema.extend({
    suggestedSizeMultiplier: z
      .number()
      .min(0)
      .max(MAX_DECISION_SIZE_MULTIPLIER)
      .nullable(),
  }).nullable(),
});

export interface DecisionOutcome {
  called: boolean;
  /** 决策服务或决策模型未给出有效结果（已按用户限制保守跳过；影子模式下仅作标记） */
  degraded: boolean;
  action: 'follow' | 'reduce' | 'skip';
  sizeMultiplier: number;
  riskLevel: number;
  reason: string;
  latencyMs: number;
  /** 可选：模型输出的相对追价滑点容忍上限（bps），执行层与用户上限取 min */
  maxOpenSlippageBps?: number;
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
 * 防挂死兜底（非延迟预算）：decision-service 内部模型调用有 60s 防挂死兜底，
 * 再加情报快照拉取与落库时间，客户端放宽到 90s，仅防止 HTTP 连接永久挂起。
 * 触发后按用户限制保守跳过，绝不绕过模型直接下单。
 */
export const DECISION_CLIENT_HANG_GUARD_MS = 90_000;

/** 决策不可用时统一的保守裁决说明 */
const UNAVAILABLE_PREFIX = '模型不可用，按用户限制保守跳过';

/**
 * decision-service /v1/evaluate HTTP 客户端
 * 硬性底线：仅限 open / add 调用；决策服务不可用 / 非 2xx / 响应非法时一律保守 skip（sizeMultiplier = 0）
 */
export class HttpDecisionClient implements DecisionEvaluator {
  private readonly baseUrl: string;
  private readonly hangGuardMs: number;
  private readonly logger: DecisionLogger;

  constructor(options: {
    baseUrl: string;
    /** 仅供测试注入，生产使用 DECISION_CLIENT_HANG_GUARD_MS */
    hangGuardMs?: number;
    logger?: DecisionLogger;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.hangGuardMs = options.hangGuardMs ?? DECISION_CLIENT_HANG_GUARD_MS;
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

    const conservativeSkip = (detail: string): DecisionOutcome => {
      const latencyMs = Date.now() - startedAt;
      this.logger.warn(
        {
          signalId: request.signalId,
          coin: request.coin,
          action: request.action,
          latencyMs,
          error: detail,
        },
        `decision-service 不可用，${UNAVAILABLE_PREFIX}`,
      );
      return {
        called: true,
        degraded: true,
        action: 'skip',
        sizeMultiplier: 0,
        riskLevel: 5,
        reason: `${UNAVAILABLE_PREFIX}：${detail}`,
        latencyMs,
      };
    };

    try {
      const response = await fetch(`${this.baseUrl}/v1/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validatedBody),
        signal: AbortSignal.timeout(this.hangGuardMs),
      });

      if (!response.ok) {
        return conservativeSkip(`decision-service 返回 HTTP ${response.status}`);
      }

      const parsed = ClientEvaluateResponseSchema.parse(await response.json());
      // 权限边界：仅当 action === 'follow' 时允许高确信放大至最多 1.25x；reduce 封顶 1.0x，skip 恒为 0；
      // 最终下单规模仍在 sizing.ts 中严格受用户 maxSingleMarginRatio / 可用余额 / maxLeverage 硬上限截断
      const maxAllowedMultiplier =
        parsed.action === 'follow' ? MAX_DECISION_SIZE_MULTIPLIER : 1;
      const safeMultiplier = Math.min(maxAllowedMultiplier, Math.max(0, parsed.sizeMultiplier));
      const modelUnavailable =
        parsed.shadowModel === null ||
        !parsed.shadowModel.executed ||
        parsed.shadowModel.errorMessage !== null;

      return {
        called: true,
        degraded: modelUnavailable,
        action: parsed.action,
        sizeMultiplier: parsed.action === 'skip' ? 0 : safeMultiplier,
        riskLevel: parsed.riskLevel,
        reason: parsed.reason,
        latencyMs: Date.now() - startedAt,
        raw: parsed,
      };
    } catch (err) {
      return conservativeSkip(err instanceof Error ? err.message : String(err));
    }
  }
}
