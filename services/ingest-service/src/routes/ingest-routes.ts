import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  EvmAddressSchema,
  IngestStatusResponseSchema,
  NetworkModeSchema,
  SyncWhitelistSubscriptionRequestSchema,
  SyncWhitelistSubscriptionResponseSchema,
  WhaleFillEventSchema,
} from '@echelonfi/contracts';
import { AppError, parseWithSchema } from '@echelonfi/service-kit';
import type { IngestServiceConfig } from '../config.js';
import type { IngestPipeline } from '../pipeline/ingest-pipeline.js';
import type { MarketDataProvider } from '../providers/types.js';

const InjectFillRequestSchema = z.object({
  network: NetworkModeSchema.optional(),
  source: WhaleFillEventSchema.shape.source.optional(),
  whaleAddress: EvmAddressSchema,
  coin: z.string().min(1),
  side: z.enum(['B', 'A']),
  dir: z.string().optional(),
  px: z.string().min(1),
  sz: z.string().min(1),
  tid: z.number().int().nonnegative().optional(),
  oid: z.number().int().nonnegative().optional(),
  hash: z.string().optional(),
  closedPnl: z.string().optional(),
  fee: z.string().optional(),
  crossed: z.boolean().optional(),
  fillTimeMs: z.number().int().nonnegative().optional(),
  persistToClickHouse: z.boolean().optional().default(false),
});

export interface RegisterIngestRoutesDeps {
  config: IngestServiceConfig;
  provider: MarketDataProvider;
  pipeline: IngestPipeline;
}

export function registerIngestRoutes(
  app: FastifyInstance,
  deps: RegisterIngestRoutesDeps,
): void {
  const { config, provider, pipeline } = deps;

  app.get('/v1/metrics', async () => {
    const conn = provider.getConnectionState();
    const subs = provider.getSubscriptions();
    const stats = pipeline.getStats();

    const baseMetrics = IngestStatusResponseSchema.parse({
      provider: provider.providerType,
      network: provider.network,
      wsConnected: conn.connected,
      subscribedWhaleCount: subs.whales.length,
      subscribedCoinCount: subs.coins.length,
      totalMarketFillsPersisted: stats.totalMarketFillsPersisted,
      totalWhaleFillsPublished: stats.totalWhaleFillsPublished,
      lastFillAt: stats.lastFillAt,
      reconnectCount: conn.reconnectCount,
    });

    return {
      ...baseMetrics,
      userFillsWhaleCount: subs.userFillsWhales.length,
      totalMarketFillsReceived: stats.totalMarketFillsReceived,
      totalMarketFillsFailed: stats.totalMarketFillsFailed,
      marketFillsBufferSize: stats.marketFillsBufferSize,
      totalTradeSliceReceived: stats.totalTradeSliceReceived,
      totalTradeSlicePersisted: stats.totalTradeSlicePersisted,
      totalTradeSliceFailed: stats.totalTradeSliceFailed,
      tradeSliceBufferSize: stats.tradeSliceBufferSize,
      lastPersistedAt: stats.lastPersistedAt,
      totalWhaleFillsDeduplicated: stats.totalWhaleFillsDeduplicated,
      ...(conn.lastError ? { lastWsError: conn.lastError } : {}),
    };
  });

  app.get('/v1/subscriptions', async () => {
    const subs = provider.getSubscriptions();
    return {
      whales: subs.whales,
      coins: subs.coins,
      userFillsWhales: subs.userFillsWhales,
      subscribedWhales: subs.whales.length,
      subscribedCoins: subs.coins.length,
      updatedAt: subs.updatedAt,
    };
  });

  app.put('/v1/subscriptions', async (request) => {
    const body = parseWithSchema(SyncWhitelistSubscriptionRequestSchema, request.body);
    const result = await provider.updateSubscriptions(body.whales, body.coins);
    return SyncWhitelistSubscriptionResponseSchema.parse(result);
  });

  app.post('/v1/internal/inject-fill', async (request) => {
    if (!config.allowTestInject) {
      throw new AppError(
        'FORBIDDEN',
        '当前处于生产模式，禁止访问内部测试信号注入接口',
        403,
      );
    }

    const body = parseWithSchema(InjectFillRequestSchema, request.body);
    const result = await pipeline.injectFill({
      network: body.network ?? provider.network,
      source: body.source,
      whaleAddress: body.whaleAddress,
      coin: body.coin,
      side: body.side,
      dir: body.dir,
      px: body.px,
      sz: body.sz,
      tid: body.tid,
      oid: body.oid,
      hash: body.hash,
      closedPnl: body.closedPnl,
      fee: body.fee,
      crossed: body.crossed,
      fillTimeMs: body.fillTimeMs,
      persistToClickHouse: body.persistToClickHouse,
    });

    return {
      accepted: true,
      deduplicated: result.deduplicated,
      streamId: result.streamId,
      event: result.event,
    };
  });
}
