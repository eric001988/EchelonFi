import type {
  ClearinghouseStateResponse,
  HlTrade,
  PositionAction,
} from './types.js';

export interface TradePrediction {
  key: string;
  user: string;
  coin: string;
  tid: number;
  tradeTime: number;
  receivedAtMs: number;
  side: 'B' | 'A';
  sz: number;
  prevPos: number;
  nextPos: number;
  action: PositionAction;
  expectedDir: string;
}

function roundToDecimals(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Math.abs(rounded) < 1 / (factor * 100) ? 0 : rounded;
}

export function classifyPositionTransition(
  prevPos: number,
  delta: number,
  decimals: number,
): { nextPos: number; action: PositionAction; expectedDir: string } {
  const nextPos = roundToDecimals(prevPos + delta, decimals);

  if (prevPos === 0) {
    const action: PositionAction = 'open';
    const expectedDir = delta > 0 ? 'Open Long' : 'Open Short';
    return { nextPos, action, expectedDir };
  }

  if (Math.sign(prevPos) === Math.sign(delta)) {
    const action: PositionAction = 'add';
    const expectedDir = prevPos > 0 ? 'Open Long' : 'Open Short';
    return { nextPos, action, expectedDir };
  }

  if (nextPos === 0) {
    const action: PositionAction = 'close';
    const expectedDir = prevPos > 0 ? 'Close Long' : 'Close Short';
    return { nextPos: 0, action, expectedDir };
  }

  if (Math.sign(nextPos) === Math.sign(prevPos)) {
    const action: PositionAction = 'reduce';
    const expectedDir = prevPos > 0 ? 'Close Long' : 'Close Short';
    return { nextPos, action, expectedDir };
  }

  const action: PositionAction = 'flip';
  const expectedDir = prevPos > 0 ? 'Long > Short' : 'Short > Long';
  return { nextPos, action, expectedDir };
}

export class PositionTracker {
  private readonly decimalsByCoin: Map<string, number>;
  private readonly positions = new Map<string, number>();
  private readonly userStateTimes = new Map<string, number>();
  public readonly predictions = new Map<string, TradePrediction>();
  public readonly actionCounts: Record<PositionAction, number> = {
    open: 0,
    add: 0,
    reduce: 0,
    close: 0,
    flip: 0,
  };

  constructor(decimalsByCoin: Map<string, number>) {
    this.decimalsByCoin = decimalsByCoin;
  }

  public initUserState(user: string, state: ClearinghouseStateResponse): void {
    const lowerUser = user.toLowerCase();
    // 清理该用户已有持仓键，避免重连校准时残留已平仓币种
    for (const key of this.positions.keys()) {
      if (key.startsWith(`${lowerUser}:`)) {
        this.positions.delete(key);
      }
    }
    this.userStateTimes.set(lowerUser, state.time);
    for (const ap of state.assetPositions) {
      const coin = ap.position.coin;
      const decimals = this.decimalsByCoin.get(coin) ?? 6;
      const szi = roundToDecimals(Number(ap.position.szi), decimals);
      if (szi !== 0) {
        this.positions.set(`${lowerUser}:${coin}`, szi);
      }
    }
  }

  public getUserStateTime(user: string): number {
    return this.userStateTimes.get(user.toLowerCase()) ?? 0;
  }

  public getPosition(user: string, coin: string): number {
    return this.positions.get(`${user.toLowerCase()}:${coin}`) ?? 0;
  }

  public applyTrade(
    user: string,
    trade: HlTrade,
    isBuyer: boolean,
    receivedAtMs: number,
  ): TradePrediction | null {
    const lowerUser = user.toLowerCase();
    const stateTime = this.userStateTimes.get(lowerUser) ?? 0;
    if (trade.time <= stateTime) {
      return null;
    }

    const key = `${lowerUser}:${trade.tid}`;
    if (this.predictions.has(key)) {
      return this.predictions.get(key) ?? null;
    }

    const sz = Number(trade.sz);
    if (!Number.isFinite(sz) || sz <= 0) {
      return null;
    }

    const decimals = this.decimalsByCoin.get(trade.coin) ?? 6;
    const posKey = `${lowerUser}:${trade.coin}`;
    const prevPos = this.positions.get(posKey) ?? 0;
    const delta = isBuyer ? sz : -sz;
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

    this.actionCounts[action] += 1;
    const prediction: TradePrediction = {
      key,
      user: lowerUser,
      coin: trade.coin,
      tid: trade.tid,
      tradeTime: trade.time,
      receivedAtMs,
      side: isBuyer ? 'B' : 'A',
      sz,
      prevPos,
      nextPos,
      action,
      expectedDir,
    };
    this.predictions.set(key, prediction);
    return prediction;
  }
}
