import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WhaleFillDeduplicator } from '../src/pipeline/deduplicator.js';
import {
  buildMarketTradeSliceRow,
  isWsTradeSnapshot,
} from '../src/providers/hl-official-ws-provider.js';

describe('ingest-service 实时跟单信号转发解耦回归单测', () => {
  it('WhaleFillDeduplicator 合并 userFills 与 trades 双通道防重复推流', () => {
    const dedup = new WhaleFillDeduplicator(100, 60_000);
    const key = dedup.buildKey(
      'mainnet',
      '0x1111111111111111111111111111111111111111',
      'BTC',
      123456,
    );
    assert.equal(dedup.markIfNew(key, 1_000), true);
    assert.equal(dedup.markIfNew(key, 2_000), false);
    assert.equal(dedup.totalDeduplicated, 1);
  });

  it('WS trades 首包快照判定与 taker/maker 派生准确隔离历史快照', () => {
    const subAt = 1_700_000_000_000;
    assert.equal(
      isWsTradeSnapshot({
        tradeTimeMs: subAt,
        subscribedAtMs: subAt,
        isFirstMessageForCoin: true,
      }),
      true,
    );
    assert.equal(
      isWsTradeSnapshot({
        tradeTimeMs: subAt - 30_000,
        subscribedAtMs: subAt,
        isFirstMessageForCoin: false,
      }),
      true,
    );
    assert.equal(
      isWsTradeSnapshot({
        tradeTimeMs: subAt + 500,
        subscribedAtMs: subAt,
        isFirstMessageForCoin: false,
      }),
      false,
    );

    const buyer = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const seller = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const row = buildMarketTradeSliceRow({
      network: 'mainnet',
      coin: 'kPEPE',
      tid: 888,
      side: 'A',
      px: '0.015',
      sz: '100000',
      users: [buyer, seller],
      fillTimeMs: subAt + 500,
      ingestedAtMs: subAt + 550,
      isSnapshot: false,
    });
    assert.equal(row.coin, 'kPEPE');
    assert.equal(row.taker_address, seller);
    assert.equal(row.maker_address, buyer);
    assert.equal(row.notional_usd, '1500.000000');
    assert.equal(row.is_ws_snapshot, 0);
  });
});
