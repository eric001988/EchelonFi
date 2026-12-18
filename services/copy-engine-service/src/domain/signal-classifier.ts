import type { NetworkMode, WhaleFillEvent } from '@echelonfi/contracts';
import type { ClassifiedSignal, OrderSide, SignalType } from '../types.js';

export function roundToDecimals(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Math.abs(rounded) < 1 / (factor * 100) ? 0 : rounded;
}

export interface TransitionClassification {
  nextPos: number;
  action: SignalType;
  expectedDir: string;
}

/**
 * 根据变更前持仓 prevPos 与本次净变化量 delta，精准递推 open / add / reduce / close / flip
 */
export function classifyPositionTransition(
  prevPos: number,
  delta: number,
  decimals: number,
): TransitionClassification {
  const nextPos = roundToDecimals(prevPos + delta, decimals);

  if (prevPos === 0) {
    return {
      nextPos,
      action: 'open',
      expectedDir: delta > 0 ? 'Open Long' : 'Open Short',
    };
  }

  if (Math.sign(prevPos) === Math.sign(delta)) {
    return {
      nextPos,
      action: 'add',
      expectedDir: prevPos > 0 ? 'Open Long' : 'Open Short',
    };
  }

  if (nextPos === 0) {
    return {
      nextPos: 0,
      action: 'close',
      expectedDir: prevPos > 0 ? 'Close Long' : 'Close Short',
    };
  }

  if (Math.sign(nextPos) === Math.sign(prevPos)) {
    return {
      nextPos,
      action: 'reduce',
      expectedDir: prevPos > 0 ? 'Close Long' : 'Close Short',
    };
  }

  return {
    nextPos,
    action: 'flip',
    expectedDir: prevPos > 0 ? 'Long > Short' : 'Short > Long',
  };
}

/**
 * 核对递推信号是否与 HL userFills 自带 dir 字段语义一致
 */
export function doesSignalMatchHlDir(
  signalType: SignalType,
  hlDir: string | undefined,
): boolean | null {
  if (!hlDir) return null;
  const normalized = hlDir.trim();
  if (signalType === 'open' || signalType === 'add') {
    return normalized === 'Open Long' || normalized === 'Open Short';
  }
  if (signalType === 'reduce' || signalType === 'close') {
    return normalized === 'Close Long' || normalized === 'Close Short';
  }
  return normalized === 'Long > Short' || normalized === 'Short > Long';
}

export interface WhaleStateInitInput {
  network: NetworkMode;
  whaleAddress: `0x${string}`;
  timeMs: number;
  positions: Array<{ coin: string; szi: number }>;
}

/**
 * 基于初始 clearinghouseState 的内存持仓递推归类器
 */
export class WhaleSignalClassifier {
  private readonly positions = new Map<string, number>();
  private readonly stateTimes = new Map<string, number>();
  private readonly seenFillKeys = new Set<string>();
  private readonly maxSeenCacheSize: number;

  constructor(maxSeenCacheSize = 100_000) {
    this.maxSeenCacheSize = maxSeenCacheSize;
  }

  private whaleKey(network: NetworkMode, whaleAddress: string): string {
    return `${network}:${whaleAddress.toLowerCase()}`;
  }

  private positionKey(network: NetworkMode, whaleAddress: string, coin: string): string {
    return `${network}:${whaleAddress.toLowerCase()}:${coin.toUpperCase()}`;
  }

  /**
   * 载入或校准鲸鱼的初始/对账 clearinghouseState 持仓快照
   */
  initWhaleState(
    input: WhaleStateInitInput,
    getSzDecimals: (coin: string) => number,
  ): void {
    const prefix = `${this.whaleKey(input.network, input.whaleAddress)}:`;
    for (const key of this.positions.keys()) {
      if (key.startsWith(prefix)) {
        this.positions.delete(key);
      }
    }

    this.stateTimes.set(this.whaleKey(input.network, input.whaleAddress), input.timeMs);

    for (const pos of input.positions) {
      const decimals = getSzDecimals(pos.coin);
      const cleanSzi = roundToDecimals(pos.szi, decimals);
      if (cleanSzi !== 0) {
        this.positions.set(
          this.positionKey(input.network, input.whaleAddress, pos.coin),
          cleanSzi,
        );
      }
    }
  }

  getStateTimeMs(network: NetworkMode, whaleAddress: string): number {
    return this.stateTimes.get(this.whaleKey(network, whaleAddress)) ?? 0;
  }

  getWhalePosition(network: NetworkMode, whaleAddress: string, coin: string): number {
    return this.positions.get(this.positionKey(network, whaleAddress, coin)) ?? 0;
  }

  hasInitialized(network: NetworkMode, whaleAddress: string): boolean {
    return this.stateTimes.has(this.whaleKey(network, whaleAddress));
  }

  /**
   * 消费单笔鲸鱼成交并递推归类为 open / add / reduce / close / flip
   * 若属于快照时间之前或重复 tid，返回 null
   */
  classifyFill(
    fill: WhaleFillEvent,
    getSzDecimals: (coin: string) => number,
    options?: { ignoreStateTime?: boolean },
  ): ClassifiedSignal | null {
    const lowerWhale = fill.whaleAddress.toLowerCase() as `0x${string}`;
    const coinUpper = fill.coin.toUpperCase();
    const stateTime = this.getStateTimeMs(fill.network, lowerWhale);

    if (!options?.ignoreStateTime && stateTime > 0 && fill.fillTimeMs <= stateTime) {
      return null;
    }

    const dedupKey = `${fill.network}:${lowerWhale}:${coinUpper}:${fill.tid}`;
    if (this.seenFillKeys.has(dedupKey)) {
      return null;
    }

    const sz = Number(fill.sz);
    if (!Number.isFinite(sz) || sz <= 0) {
      return null;
    }

    const decimals = getSzDecimals(coinUpper);
    const posKey = this.positionKey(fill.network, lowerWhale, coinUpper);
    const prevPos = this.positions.get(posKey) ?? 0;
    const isBuy = fill.side === 'B';
    const delta = isBuy ? sz : -sz;
    const { nextPos, action, expectedDir } = classifyPositionTransition(
      prevPos,
      delta,
      decimals,
    );

    if (nextPos === 0) {
      this.positions.delete(posKey);
    } else {
      this.positions.set(posKey, nextPos);
    }

    if (this.seenFillKeys.size >= this.maxSeenCacheSize) {
      const oldest = this.seenFillKeys.values().next().value;
      if (oldest) this.seenFillKeys.delete(oldest);
    }
    this.seenFillKeys.add(dedupKey);

    const orderSide: OrderSide = isBuy ? 'buy' : 'sell';
    return {
      network: fill.network,
      whaleAddress: lowerWhale,
      coin: fill.coin,
      signalType: action,
      side: orderSide,
      whalePx: fill.px,
      whaleSz: fill.sz,
      prevPos,
      nextPos,
      sourceTid: fill.tid,
      signalTimeMs: fill.fillTimeMs,
      rawPayload: {
        ...fill,
        prevPos,
        nextPos,
        expectedDir,
      },
    };
  }
}
