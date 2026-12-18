import type { NetworkMode } from '@echelonfi/contracts';
import type { CopyEngine, EngineLogger } from './copy-engine.js';

export interface ReconcileReport {
  checkedAtMs: number;
  syncedWhales: number;
  checkedSubscriptions: number;
  correctedPositions: number;
  newlyDecoupledCoins: Array<{ subscriptionId: string; coin: string }>;
}

/**
 * 定时对账器（每 60 秒比对内存持仓与 HL 链上 clearinghouseState，修正偏差并识别脱钩）
 */
export class PositionReconciler {
  private readonly engine: CopyEngine;
  private readonly intervalMs: number;
  private readonly logger: EngineLogger;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: {
    engine: CopyEngine;
    intervalMs: number;
    logger?: EngineLogger;
  }) {
    this.engine = options.engine;
    this.intervalMs = options.intervalMs;
    this.logger = options.logger ?? {
      info: (obj, msg) => console.log(msg, JSON.stringify(obj)),
      warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
      error: (obj, msg) => console.error(msg, JSON.stringify(obj)),
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.reconcileOnce().catch((err) => {
        this.logger.warn({ error: String(err) }, '60 秒定时对账执行异常');
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 执行单次全量对账
   */
  async reconcileOnce(): Promise<ReconcileReport> {
    if (this.running) {
      return {
        checkedAtMs: Date.now(),
        syncedWhales: 0,
        checkedSubscriptions: 0,
        correctedPositions: 0,
        newlyDecoupledCoins: [],
      };
    }
    this.running = true;

    try {
      const activeSubs = await this.engine.repo.listAllActiveSubscriptions();
      const uniqueWhales = new Map<string, { network: NetworkMode; whaleAddress: `0x${string}` }>();

      for (const sub of activeSubs) {
        const wKey = `${sub.network}:${sub.whaleAddress.toLowerCase()}`;
        if (!uniqueWhales.has(wKey)) {
          uniqueWhales.set(wKey, {
            network: sub.network,
            whaleAddress: sub.whaleAddress as `0x${string}`,
          });
        }
      }

      // 1. 刷新鲸鱼链上持仓基准
      for (const whale of uniqueWhales.values()) {
        await this.engine.syncWhaleSnapshot(whale.network, whale.whaleAddress);
      }

      let correctedPositions = 0;
      const newlyDecoupledCoins: Array<{ subscriptionId: string; coin: string }> = [];

      // 2. 逐订阅核对跟单账户真实持仓
      for (const sub of activeSubs) {
        const addr = sub.copyAccountAddress as `0x${string}`;
        const [chainSnap, openOrders] = await Promise.all([
          this.engine.adapter.getAccountSnapshot(sub.network, addr),
          this.engine.adapter.getOpenOrders(sub.network, addr),
        ]);

        const slByCoin = new Map<string, number>();
        for (const o of openOrders) {
          if (o.isTrigger && o.reduceOnly) {
            slByCoin.set(o.coin.toUpperCase(), o.oid);
          }
        }

        const chainPosByCoin = new Map<
          string,
          { coin: string; szi: number; entryPx: number }
        >();
        for (const p of chainSnap.positions) {
          if (Math.abs(p.szi) > 1e-12) {
            chainPosByCoin.set(p.coin.toUpperCase(), p);
          }
        }

        const memPositions = this.engine
          .getAllFollowerPositions()
          .filter((p) => p.subscriptionId === sub.id);
        const memByCoin = new Map(memPositions.map((p) => [p.coin.toUpperCase(), p]));

        const allCoins = new Set([...chainPosByCoin.keys(), ...memByCoin.keys()]);
        for (const upperCoin of allCoins) {
          const chainPos = chainPosByCoin.get(upperCoin);
          const memPos = memByCoin.get(upperCoin);
          const chainSzi = chainPos?.szi ?? 0;
          const memSzi = memPos?.szi ?? 0;

          if (Math.abs(chainSzi - memSzi) > 1e-6) {
            correctedPositions += 1;
            const lastMut = this.engine.getLastMutationTime(sub.id, upperCoin);
            const recentlyMutated = Date.now() - lastMut < 5_000;

            // 若内存已有预期持仓而链上发生非引擎操作的变化，视为用户手动介入导致脱钩
            if (!recentlyMutated && (memSzi !== 0 || chainSzi !== 0)) {
              await this.engine.repo.addDecoupledCoin(sub.id, upperCoin);
              newlyDecoupledCoins.push({ subscriptionId: sub.id, coin: upperCoin });
              this.logger.warn(
                {
                  subscriptionId: sub.id,
                  coin: upperCoin,
                  memSzi,
                  chainSzi,
                },
                '对账发现跟单持仓与链上不一致，已以链上为准修正并标记脱钩',
              );
            }

            this.engine.setFollowerPositionForSync({
              subscriptionId: sub.id,
              copyAccountAddress: addr,
              coin: chainPos?.coin ?? memPos?.coin ?? upperCoin,
              szi: chainSzi,
              entryPx: chainPos?.entryPx ?? memPos?.entryPx ?? 0,
              activeStopLossOid: slByCoin.get(upperCoin) ?? null,
              updatedAtMs: chainSnap.timeMs,
            });
          } else if (memPos) {
            memPos.activeStopLossOid = slByCoin.get(upperCoin) ?? null;
          }
        }
      }

      return {
        checkedAtMs: Date.now(),
        syncedWhales: uniqueWhales.size,
        checkedSubscriptions: activeSubs.length,
        correctedPositions,
        newlyDecoupledCoins,
      };
    } finally {
      this.running = false;
    }
  }
}
