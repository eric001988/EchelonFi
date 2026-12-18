import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MarketSnapshotQuerySchema, NetworkModeSchema } from '@echelonfi/contracts';
import { parseWithSchema } from '@echelonfi/service-kit';
import type { IntelCollector } from './collector.js';
import type { IntelConfig } from './config.js';

const RefreshSnapshotsBodySchema = z
  .object({
    network: NetworkModeSchema.optional(),
    coins: z.array(z.string().min(1)).optional(),
  })
  .default({});

const CoinSnapshotQuerySchema = z.object({
  network: NetworkModeSchema.optional(),
});

/** 注册情报采集服务 REST 路由 */
export function registerIntelRoutes(params: {
  app: FastifyInstance;
  config: IntelConfig;
  collector: IntelCollector;
}): void {
  const { app, config, collector } = params;

  /** 批量查询市场快照 */
  app.get('/v1/snapshots', async (request) => {
    const query = parseWithSchema(
      MarketSnapshotQuerySchema.extend({
        network: NetworkModeSchema.default(config.pollNetwork),
      }),
      request.query ?? {},
    );
    return collector.getSnapshots({
      coins: query.coins,
      network: query.network,
    });
  });

  /** 查询单个币种最新快照 */
  app.get('/v1/snapshots/:coin', async (request) => {
    const { coin } = parseWithSchema(z.object({ coin: z.string().min(1) }), request.params);
    const query = parseWithSchema(CoinSnapshotQuerySchema, request.query ?? {});
    const network = query.network ?? config.pollNetwork;
    return collector.getSnapshotByCoin(coin, network);
  });

  /** 查询全局市场风险汇总状态 */
  app.get('/v1/risk', async (request) => {
    const query = parseWithSchema(CoinSnapshotQuerySchema, request.query ?? {});
    const network = query.network ?? config.pollNetwork;
    return collector.getGlobalRisk(network);
  });

  /** 立即触发一次采集并写入 ClickHouse + Redis */
  app.post('/v1/snapshots/refresh', async (request) => {
    const body = parseWithSchema(RefreshSnapshotsBodySchema, request.body ?? {});
    return collector.collectAndPersist({
      network: body.network ?? config.pollNetwork,
      extraCoins: body.coins,
    });
  });
}
