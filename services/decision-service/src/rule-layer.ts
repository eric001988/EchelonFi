import type {
  EvaluateRequest,
  MarketSnapshotDto,
  RuleLayerResult,
} from '@echelonfi/contracts';

export interface RuleEvaluationOutput {
  ruleLayer: RuleLayerResult;
  defaultRiskLevel: number;
  notes: string[];
}

/**
 * 第一层：确定性规则量化评估（币种白名单、极端资金费、鲸鱼降级标识、杠杆与波动检查）
 */
export function evaluateRuleLayer(params: {
  request: EvaluateRequest;
  snapshot: MarketSnapshotDto | null;
  allowedCoins: Set<string>;
}): RuleEvaluationOutput {
  const { request, snapshot, allowedCoins } = params;
  const coin = request.coin.trim().toUpperCase();
  const notes: string[] = [];

  let hardVeto = false;
  let vetoReason: string | null = null;
  let score = 85;

  // 1. 币种白名单检查
  if (!allowedCoins.has(coin)) {
    hardVeto = true;
    vetoReason = `币种 ${coin} 不在跟单白名单内`;
    notes.push(vetoReason);
    score = 0;
  }

  // 2. 鲸鱼降级/淘汰标识检查
  if (
    request.whaleStatus === 'demoted' ||
    request.whaleStatus === 'eliminated' ||
    request.whaleTier === 'eliminated'
  ) {
    hardVeto = true;
    const msg = `鲸鱼 ${request.whaleAddress} 状态异常 (status=${request.whaleStatus}, tier=${request.whaleTier})`;
    vetoReason = vetoReason ? `${vetoReason}; ${msg}` : msg;
    notes.push(msg);
    score = 0;
  } else if (request.whaleStatus === 'candidate') {
    score -= 10;
    notes.push('鲸鱼仍为 candidate 状态 (-10)');
  }

  // 3. 鲸鱼分级微调
  if (request.whaleTier === 'S') {
    score += 10;
  } else if (request.whaleTier === 'B') {
    score -= 10;
  }

  // 4. 杠杆风险检查
  if (request.whaleLeverage !== undefined && request.whaleLeverage > 20) {
    score -= 20;
    notes.push(`鲸鱼杠杆过高 ${request.whaleLeverage}x (-20)`);
  }

  // 5. 市场快照与极端资金费率检查
  if (!snapshot) {
    score -= 10;
    notes.push('缺少实时市场快照，保守扣分 (-10)');
  } else {
    const funding = Number(snapshot.fundingRate);
    if (Number.isFinite(funding)) {
      const absFunding = Math.abs(funding);
      const crowdedSameSide =
        (request.side === 'buy' && funding >= 0.0008) ||
        (request.side === 'sell' && funding <= -0.0008);

      if (absFunding >= 0.0015) {
        hardVeto = true;
        const msg = `资金费率达到极端水平 (${(funding * 100).toFixed(4)}%)`;
        vetoReason = vetoReason ? `${vetoReason}; ${msg}` : msg;
        notes.push(msg);
        score = Math.min(score, 15);
      } else if (crowdedSameSide || absFunding >= 0.0005) {
        score -= 20;
        notes.push(`资金费率偏高/拥挤 (${(funding * 100).toFixed(4)}%) (-20)`);
      }
    }

    if (snapshot.volatility1h !== null && snapshot.volatility1h >= 0.03) {
      score -= 20;
      notes.push(`1h 波动率偏高 (${(snapshot.volatility1h * 100).toFixed(2)}%) (-20)`);
    }

    if (snapshot.regime === 'extreme') {
      score -= 15;
      notes.push('市场处于 extreme 状态 (-15)');
    }
  }

  // 6. 风险偏好加减权
  if (request.riskPreference === 'conservative') {
    score -= 5;
  } else if (request.riskPreference === 'aggressive') {
    score += 5;
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  const baseSizeMultiplier = hardVeto
    ? 0
    : clampedScore >= 80
      ? 1
      : clampedScore >= 60
        ? 0.75
        : clampedScore >= 40
          ? 0.5
          : 0.25;

  const defaultRiskLevel = hardVeto
    ? 5
    : clampedScore >= 80
      ? 1
      : clampedScore >= 65
        ? 2
        : clampedScore >= 50
          ? 3
          : 4;

  return {
    ruleLayer: {
      passed: !hardVeto,
      hardVeto,
      vetoReason,
      baseScore: clampedScore,
      baseSizeMultiplier,
    },
    defaultRiskLevel,
    notes,
  };
}
