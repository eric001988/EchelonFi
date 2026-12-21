import crypto from 'node:crypto';
import type { NetworkMode } from '@echelonfi/contracts';
import {
  BUILDER_FEE_TENTHS_BPS,
  createHlClients,
  HlExchangeOperator,
  HlInfoReader,
} from '@echelonfi/hl-sdk';
import type { OrderResponse } from '@nktkas/hyperliquid/api/exchange';
import type {
  AccountChainSnapshot,
  OpenOrderSnapshot,
  OrderSide,
  OrderStatus,
  PerpAssetSpec,
} from '../types.js';
import type { AccountSignerProvider } from './account-client.js';

export interface ExecuteIocOrderParams {
  network: NetworkMode;
  copyAccountId: string;
  copyAccountAddress: `0x${string}`;
  coin: string;
  side: OrderSide;
  limitPx: string;
  sz: string;
  reduceOnly: boolean;
  cloid: `0x${string}`;
  /** 开/加仓前需同步的目标杠杆倍数（已截断） */
  leverage?: number;
  /** 强制附带 Builder Fee（0.05% => f: 50） */
  builder: {
    b: `0x${string}`;
    f: number;
  };
  /** 模拟执行参考成交价（dryRun 模式下用于估算撮合价） */
  simFillPx?: string;
}

export interface ExecuteIocOrderResult {
  status: OrderStatus;
  hlOid: number | null;
  hlTid: number | null;
  filledSz: string;
  avgPx: string;
  feeUsdc: string;
  builderFeeUsdc: string;
  errorMessage: string | null;
}

export interface PlaceStopLossParams {
  network: NetworkMode;
  copyAccountId: string;
  copyAccountAddress: `0x${string}`;
  coin: string;
  isBuy: boolean;
  triggerPx: string;
  limitPx: string;
  sz: string;
  reduceOnly: boolean;
  cloid: `0x${string}`;
}

export interface PlaceStopLossResult {
  status: OrderStatus;
  hlOid: number | null;
  errorMessage: string | null;
}

export interface CancelOrderRequest {
  network: NetworkMode;
  copyAccountId: string;
  copyAccountAddress: `0x${string}`;
  items: Array<{ coin: string; oid: number }>;
}

/**
 * 统一执行层适配器（隔离模拟执行 dryRun/replay 与真实 HL 执行）
 */
export interface ExecutionAdapter {
  readonly mode: 'dry_run' | 'real_hl';
  resolveAsset(network: NetworkMode, coin: string): Promise<PerpAssetSpec>;
  getAllMids(network: NetworkMode): Promise<Record<string, string>>;
  getWhaleSnapshot(network: NetworkMode, whaleAddress: `0x${string}`): Promise<AccountChainSnapshot>;
  getAccountSnapshot(network: NetworkMode, copyAccountAddress: `0x${string}`): Promise<AccountChainSnapshot>;
  getOpenOrders(network: NetworkMode, copyAccountAddress: `0x${string}`): Promise<OpenOrderSnapshot[]>;
  placeIocOrder(params: ExecuteIocOrderParams): Promise<ExecuteIocOrderResult>;
  placeStopLossOrder(params: PlaceStopLossParams): Promise<PlaceStopLossResult>;
  cancelOrders(params: CancelOrderRequest): Promise<void>;
}

const DEFAULT_FALLBACK_ASSETS: Record<string, PerpAssetSpec> = {
  BTC: { coin: 'BTC', assetIndex: 0, szDecimals: 5, maxLeverage: 40 },
  ETH: { coin: 'ETH', assetIndex: 1, szDecimals: 4, maxLeverage: 25 },
  SOL: { coin: 'SOL', assetIndex: 2, szDecimals: 2, maxLeverage: 20 },
  ARB: { coin: 'ARB', assetIndex: 3, szDecimals: 1, maxLeverage: 20 },
  SUI: { coin: 'SUI', assetIndex: 4, szDecimals: 1, maxLeverage: 20 },
};

/** 强制校验 builder: { b, f: 50 } */
export function assertValidBuilderFee(builder: { b: string; f: number }): void {
  if (!/^0x[a-fA-F0-9]{40}$/.test(builder.b)) {
    throw new Error(`非法的 builder 地址: ${builder.b}`);
  }
  if (builder.f !== BUILDER_FEE_TENTHS_BPS) {
    throw new Error(
      `Builder Fee 必须固定为 ${BUILDER_FEE_TENTHS_BPS} (0.05%)，当前为 ${builder.f}`,
    );
  }
}

export function generateCloid(): `0x${string}` {
  return `0x${crypto.randomBytes(16).toString('hex')}`;
}

interface SimPositionRecord {
  szi: number;
  entryPx: number;
  leverageValue: number;
  marginUsedUsdc?: number;
  positionValueUsdc?: number;
  unrealizedPnlUsdc?: number;
}

interface SimAccountState {
  equityUsdc: number;
  positions: Map<string, SimPositionRecord>;
  openOrders: Map<number, OpenOrderSnapshot>;
}

/**
 * 模拟执行适配器（用于 dryRun / testnetReplay / 单元测试，不发真实链上交易）
 */
export class DryRunExecutionAdapter implements ExecutionAdapter {
  public readonly mode = 'dry_run' as const;
  private readonly infoReaders = new Map<NetworkMode, HlInfoReader>();
  private readonly metaResolvers = new Map<
    NetworkMode,
    ReturnType<typeof createHlClients>['metaResolver']
  >();
  private readonly customAssets = new Map<string, PerpAssetSpec>();
  private readonly simAccounts = new Map<string, SimAccountState>();
  private readonly simWhaleStates = new Map<string, AccountChainSnapshot>();
  private readonly simMids = new Map<string, string>();
  private readonly enableRemoteInfo: boolean;
  private nextSimOid = 900_000_000;
  private nextSimTid = 700_000_000;

  constructor(options?: {
    enableRemoteInfo?: boolean;
    hlApiUrl?: string;
    assets?: PerpAssetSpec[];
    initialEquityUsdc?: number;
  }) {
    this.enableRemoteInfo = options?.enableRemoteInfo ?? false;
    this.defaultEquityUsdc = options?.initialEquityUsdc ?? 1000;
    for (const asset of options?.assets ?? Object.values(DEFAULT_FALLBACK_ASSETS)) {
      this.customAssets.set(asset.coin.toUpperCase(), asset);
    }
    if (this.enableRemoteInfo) {
      for (const net of ['mainnet', 'testnet'] as const) {
        const sdk = createHlClients({ network: net, apiUrl: options?.hlApiUrl });
        this.infoReaders.set(net, new HlInfoReader(sdk.infoClient, sdk.config));
        this.metaResolvers.set(net, sdk.metaResolver);
      }
    }
  }

  private readonly defaultEquityUsdc: number;

  setSimMid(coin: string, px: string): void {
    this.simMids.set(coin.toUpperCase(), px);
  }

  setSimWhaleSnapshot(snapshot: AccountChainSnapshot): void {
    this.simWhaleStates.set(snapshot.address.toLowerCase(), snapshot);
  }

  setSimAccountState(
    address: `0x${string}`,
    equityUsdc: number,
    positions: Array<{
      coin: string;
      szi: number;
      entryPx: number;
      leverageValue?: number;
      marginUsedUsdc?: number;
      positionValueUsdc?: number;
      unrealizedPnlUsdc?: number;
    }> = [],
  ): void {
    const posMap = new Map<string, SimPositionRecord>();
    for (const p of positions) {
      posMap.set(p.coin.toUpperCase(), {
        szi: p.szi,
        entryPx: p.entryPx,
        leverageValue: p.leverageValue !== undefined && p.leverageValue > 0 ? p.leverageValue : 5,
        ...(p.marginUsedUsdc !== undefined ? { marginUsedUsdc: p.marginUsedUsdc } : {}),
        ...(p.positionValueUsdc !== undefined ? { positionValueUsdc: p.positionValueUsdc } : {}),
        ...(p.unrealizedPnlUsdc !== undefined ? { unrealizedPnlUsdc: p.unrealizedPnlUsdc } : {}),
      });
    }
    this.simAccounts.set(address.toLowerCase(), {
      equityUsdc,
      positions: posMap,
      openOrders: new Map(),
    });
  }

  private getOrCreateSimAccount(address: `0x${string}`): SimAccountState {
    const key = address.toLowerCase();
    let acc = this.simAccounts.get(key);
    if (!acc) {
      acc = {
        equityUsdc: this.defaultEquityUsdc,
        positions: new Map(),
        openOrders: new Map(),
      };
      this.simAccounts.set(key, acc);
    }
    return acc;
  }

  async resolveAsset(network: NetworkMode, coin: string): Promise<PerpAssetSpec> {
    const upper = coin.toUpperCase();
    const resolver = this.metaResolvers.get(network);
    if (resolver) {
      try {
        const asset = await resolver.resolveAsset(upper);
        return {
          coin: asset.coin,
          assetIndex: asset.assetIndex,
          szDecimals: asset.szDecimals,
          maxLeverage: asset.maxLeverage,
        };
      } catch {
        // 回退至本地元数据
      }
    }
    const local = this.customAssets.get(upper);
    if (local) return local;
    return { coin: upper, assetIndex: 999, szDecimals: 4, maxLeverage: 20 };
  }

  async getAllMids(network: NetworkMode): Promise<Record<string, string>> {
    const reader = this.infoReaders.get(network);
    const merged: Record<string, string> = {};
    if (reader) {
      try {
        Object.assign(merged, await reader.getAllMids());
      } catch {
        // 离线回退
      }
    }
    for (const [k, v] of this.simMids.entries()) {
      merged[k] = v;
    }
    return merged;
  }

  async getWhaleSnapshot(
    network: NetworkMode,
    whaleAddress: `0x${string}`,
  ): Promise<AccountChainSnapshot> {
    const custom = this.simWhaleStates.get(whaleAddress.toLowerCase());
    if (custom) return custom;

    const reader = this.infoReaders.get(network);
    if (reader) {
      try {
        const state = await reader.getClearinghouseState(whaleAddress);
        return mapClearinghouseResponse(whaleAddress, state);
      } catch {
        // 离线或无网络时返回空持仓快照
      }
    }
    return {
      address: whaleAddress,
      accountValueUsdc: 0,
      withdrawableUsdc: 0,
      positions: [],
      timeMs: Date.now(),
    };
  }

  async getAccountSnapshot(
    _network: NetworkMode,
    copyAccountAddress: `0x${string}`,
  ): Promise<AccountChainSnapshot> {
    const acc = this.getOrCreateSimAccount(copyAccountAddress);
    let totalMarginUsedUsdc = 0;
    const positions = [...acc.positions.entries()].map(([coin, pos]) => {
      const lev = pos.leverageValue > 0 ? pos.leverageValue : 5;
      const positionValueUsdc =
        pos.positionValueUsdc !== undefined ? pos.positionValueUsdc : Math.abs(pos.szi) * pos.entryPx;
      const marginUsedUsdc =
        pos.marginUsedUsdc !== undefined ? pos.marginUsedUsdc : positionValueUsdc / lev;
      totalMarginUsedUsdc += marginUsedUsdc;
      return {
        coin,
        szi: pos.szi,
        entryPx: pos.entryPx,
        leverageValue: lev,
        marginUsedUsdc,
        positionValueUsdc,
        ...(pos.unrealizedPnlUsdc !== undefined ? { unrealizedPnlUsdc: pos.unrealizedPnlUsdc } : {}),
      };
    });
    return {
      address: copyAccountAddress,
      accountValueUsdc: acc.equityUsdc,
      withdrawableUsdc: acc.equityUsdc,
      totalMarginUsedUsdc,
      positions,
      timeMs: Date.now(),
    };
  }

  async getOpenOrders(
    _network: NetworkMode,
    copyAccountAddress: `0x${string}`,
  ): Promise<OpenOrderSnapshot[]> {
    const acc = this.getOrCreateSimAccount(copyAccountAddress);
    return [...acc.openOrders.values()];
  }

  async placeIocOrder(params: ExecuteIocOrderParams): Promise<ExecuteIocOrderResult> {
    assertValidBuilderFee(params.builder);

    const acc = this.getOrCreateSimAccount(params.copyAccountAddress);
    const sz = Number(params.sz);
    const fillPx = Number(params.simFillPx ?? params.limitPx);
    const limitPx = Number(params.limitPx);

    // 检查价格保护：买单成交价不能高于限价，卖单成交价不能低于限价
    if ((params.side === 'buy' && fillPx > limitPx) || (params.side === 'sell' && fillPx < limitPx)) {
      return {
        status: 'canceled',
        hlOid: (this.nextSimOid += 1),
        hlTid: null,
        filledSz: '0',
        avgPx: '0',
        feeUsdc: '0',
        builderFeeUsdc: '0',
        errorMessage: 'IOC 价格超出保护上限，未成交已撤单',
      };
    }

    const coinUpper = params.coin.toUpperCase();
    const existing = acc.positions.get(coinUpper);
    const delta = params.side === 'buy' ? sz : -sz;
    const prevSzi = existing?.szi ?? 0;

    let actualFillSz = sz;
    if (params.reduceOnly) {
      if (prevSzi === 0 || Math.sign(prevSzi) === Math.sign(delta)) {
        return {
          status: 'rejected',
          hlOid: null,
          hlTid: null,
          filledSz: '0',
          avgPx: '0',
          feeUsdc: '0',
          builderFeeUsdc: '0',
          errorMessage: 'reduceOnly 订单无反向可平持仓',
        };
      }
      actualFillSz = Math.min(sz, Math.abs(prevSzi));
    }

    const signedDelta = params.side === 'buy' ? actualFillSz : -actualFillSz;
    const nextSzi = Number((prevSzi + signedDelta).toFixed(8));

    // 计算模拟已实现盈亏并更新账户权益
    if (existing && Math.sign(prevSzi) !== Math.sign(signedDelta)) {
      const closedQty = Math.min(Math.abs(prevSzi), actualFillSz);
      const realizedPnl =
        prevSzi > 0
          ? (fillPx - existing.entryPx) * closedQty
          : (existing.entryPx - fillPx) * closedQty;
      acc.equityUsdc += realizedPnl;
    }

    const notional = actualFillSz * fillPx;
    const takerFee = notional * 0.00035;
    const builderFee = notional * (params.builder.f / 100_000);
    acc.equityUsdc = Math.max(0, acc.equityUsdc - takerFee - builderFee);

    const effectiveLev =
      params.leverage !== undefined && params.leverage > 0
        ? params.leverage
        : existing?.leverageValue ?? 5;
    if (Math.abs(nextSzi) < 1e-9) {
      acc.positions.delete(coinUpper);
    } else if (!existing || Math.sign(prevSzi) !== Math.sign(nextSzi)) {
      acc.positions.set(coinUpper, { szi: nextSzi, entryPx: fillPx, leverageValue: effectiveLev });
    } else if (Math.abs(nextSzi) > Math.abs(prevSzi)) {
      const totalNotional = Math.abs(prevSzi) * existing.entryPx + actualFillSz * fillPx;
      acc.positions.set(coinUpper, {
        szi: nextSzi,
        entryPx: totalNotional / Math.abs(nextSzi),
        leverageValue: effectiveLev,
      });
    } else {
      acc.positions.set(coinUpper, {
        szi: nextSzi,
        entryPx: existing.entryPx,
        leverageValue: existing.leverageValue,
      });
    }

    return {
      status: 'filled',
      hlOid: (this.nextSimOid += 1),
      hlTid: (this.nextSimTid += 1),
      filledSz: String(actualFillSz),
      avgPx: String(fillPx),
      feeUsdc: takerFee.toFixed(8),
      builderFeeUsdc: builderFee.toFixed(8),
      errorMessage: null,
    };
  }

  async placeStopLossOrder(params: PlaceStopLossParams): Promise<PlaceStopLossResult> {
    const acc = this.getOrCreateSimAccount(params.copyAccountAddress);
    const oid = (this.nextSimOid += 1);
    acc.openOrders.set(oid, {
      oid,
      coin: params.coin,
      side: params.isBuy ? 'B' : 'A',
      sz: Number(params.sz),
      limitPx: Number(params.limitPx),
      triggerPx: Number(params.triggerPx),
      isTrigger: true,
      reduceOnly: params.reduceOnly,
      cloid: params.cloid,
    });
    return {
      status: 'resting',
      hlOid: oid,
      errorMessage: null,
    };
  }

  async cancelOrders(params: CancelOrderRequest): Promise<void> {
    const acc = this.getOrCreateSimAccount(params.copyAccountAddress);
    for (const item of params.items) {
      acc.openOrders.delete(item.oid);
    }
  }
}

/**
 * 真实 HL 执行适配器（通过 account-service 获取 API 钱包签名上下文下单）
 */
export class RealHlExecutionAdapter implements ExecutionAdapter {
  public readonly mode = 'real_hl' as const;
  private readonly accountSignerProvider: AccountSignerProvider;
  private readonly hlApiUrl?: string;
  private readonly clientsByNetwork = new Map<NetworkMode, ReturnType<typeof createHlClients>>();
  private readonly infoByNetwork = new Map<NetworkMode, HlInfoReader>();
  private readonly leverageCache = new Map<string, number>();

  constructor(options: {
    accountSignerProvider: AccountSignerProvider;
    hlApiUrl?: string;
  }) {
    this.accountSignerProvider = options.accountSignerProvider;
    this.hlApiUrl = options.hlApiUrl;
  }

  private getNetworkSdk(network: NetworkMode): ReturnType<typeof createHlClients> {
    let client = this.clientsByNetwork.get(network);
    if (!client) {
      client = createHlClients({ network, apiUrl: this.hlApiUrl });
      this.clientsByNetwork.set(network, client);
      this.infoByNetwork.set(network, new HlInfoReader(client.infoClient, client.config));
    }
    return client;
  }

  private getInfoReader(network: NetworkMode): HlInfoReader {
    this.getNetworkSdk(network);
    return this.infoByNetwork.get(network)!;
  }

  private async getExchangeOperator(
    network: NetworkMode,
    copyAccountId: string,
  ): Promise<HlExchangeOperator> {
    const sdk = this.getNetworkSdk(network);
    const signer = await this.accountSignerProvider.getCopyAccountSigner(copyAccountId);
    const exchangeClient = sdk.createExchangeClientFromKey(signer.agentPrivateKey);
    return new HlExchangeOperator(exchangeClient, sdk.infoClient, sdk.metaResolver);
  }

  async resolveAsset(network: NetworkMode, coin: string): Promise<PerpAssetSpec> {
    const sdk = this.getNetworkSdk(network);
    const asset = await sdk.metaResolver.resolveAsset(coin);
    return {
      coin: asset.coin,
      assetIndex: asset.assetIndex,
      szDecimals: asset.szDecimals,
      maxLeverage: asset.maxLeverage,
    };
  }

  async getAllMids(network: NetworkMode): Promise<Record<string, string>> {
    return this.getInfoReader(network).getAllMids();
  }

  async getWhaleSnapshot(
    network: NetworkMode,
    whaleAddress: `0x${string}`,
  ): Promise<AccountChainSnapshot> {
    const state = await this.getInfoReader(network).getClearinghouseState(whaleAddress);
    return mapClearinghouseResponse(whaleAddress, state);
  }

  async getAccountSnapshot(
    network: NetworkMode,
    copyAccountAddress: `0x${string}`,
  ): Promise<AccountChainSnapshot> {
    const state = await this.getInfoReader(network).getClearinghouseState(copyAccountAddress);
    return mapClearinghouseResponse(copyAccountAddress, state);
  }

  async getOpenOrders(
    network: NetworkMode,
    copyAccountAddress: `0x${string}`,
  ): Promise<OpenOrderSnapshot[]> {
    const orders = await this.getInfoReader(network).getFrontendOpenOrders(copyAccountAddress);
    return orders.map((o) => ({
      oid: o.oid,
      coin: o.coin,
      side: o.side,
      sz: Number(o.sz),
      limitPx: Number(o.limitPx),
      triggerPx: o.triggerPx ? Number(o.triggerPx) : undefined,
      isTrigger: o.isTrigger,
      reduceOnly: o.reduceOnly,
      cloid: o.cloid ?? undefined,
    }));
  }

  async placeIocOrder(params: ExecuteIocOrderParams): Promise<ExecuteIocOrderResult> {
    assertValidBuilderFee(params.builder);

    const sdk = this.getNetworkSdk(params.network);
    const signer = await this.accountSignerProvider.getCopyAccountSigner(params.copyAccountId);
    const exchangeClient = sdk.createExchangeClientFromKey(signer.agentPrivateKey);
    const operator = new HlExchangeOperator(exchangeClient, sdk.infoClient, sdk.metaResolver);

    if (!params.reduceOnly && params.leverage) {
      const asset = await sdk.metaResolver.resolveAsset(params.coin);
      const targetLev = Math.max(1, Math.min(asset.maxLeverage, Math.floor(params.leverage)));
      const levKey = `${params.network}:${params.copyAccountId}:${asset.coin.toUpperCase()}`;
      if (this.leverageCache.get(levKey) !== targetLev) {
        await withTransientRetry(() =>
          exchangeClient.updateLeverage({
            asset: asset.assetIndex,
            isCross: true,
            leverage: targetLev,
          }),
        );
        this.leverageCache.set(levKey, targetLev);
      }
    }

    const res = await withTransientRetry(() =>
      operator.placeIocOrder({
        coin: params.coin,
        isBuy: params.side === 'buy',
        px: params.limitPx,
        sz: params.sz,
        reduceOnly: params.reduceOnly,
        cloid: params.cloid,
        builder: {
          b: params.builder.b,
          f: params.builder.f,
        },
      }),
    );

    const parsed = parseOrderResponseStatus(res);
    if (parsed.status === 'filled') {
      const filledNum = Number(parsed.filledSz);
      const reqNum = Number(params.sz);
      const status: OrderStatus =
        filledNum > 0 && filledNum < reqNum * 0.999 ? 'partial' : 'filled';
      const notional = filledNum * Number(parsed.avgPx);
      const builderFeeUsdc = (notional * (params.builder.f / 100_000)).toFixed(8);
      const feeUsdc = (notional * 0.00035).toFixed(8);
      return {
        status,
        hlOid: parsed.hlOid,
        hlTid: null,
        filledSz: parsed.filledSz,
        avgPx: parsed.avgPx,
        feeUsdc,
        builderFeeUsdc,
        errorMessage: null,
      };
    }

    return {
      status: parsed.status,
      hlOid: parsed.hlOid,
      hlTid: null,
      filledSz: '0',
      avgPx: '0',
      feeUsdc: '0',
      builderFeeUsdc: '0',
      errorMessage: parsed.errorMessage,
    };
  }

  async placeStopLossOrder(params: PlaceStopLossParams): Promise<PlaceStopLossResult> {
    const trig = Number(params.triggerPx);
    const lim = Number(params.limitPx);
    if (params.isBuy && lim < trig) {
      throw new Error(`空头止损保护限价(${lim})不能低于触发价(${trig})`);
    }
    if (!params.isBuy && lim > trig) {
      throw new Error(`多头止损保护限价(${lim})不能高于触发价(${trig})`);
    }

    const operator = await this.getExchangeOperator(params.network, params.copyAccountId);
    const res = await withTransientRetry(() =>
      operator.placeStopLossOrder({
        coin: params.coin,
        isBuy: params.isBuy,
        triggerPx: params.triggerPx,
        limitPx: params.limitPx,
        sz: params.sz,
        isMarket: true,
        reduceOnly: params.reduceOnly,
        cloid: params.cloid,
      }),
    );

    const parsed = parseOrderResponseStatus(res);
    return {
      status: parsed.status === 'filled' ? 'filled' : parsed.status === 'rejected' ? 'rejected' : 'resting',
      hlOid: parsed.hlOid,
      errorMessage: parsed.errorMessage,
    };
  }

  async cancelOrders(params: CancelOrderRequest): Promise<void> {
    if (params.items.length === 0) return;
    const operator = await this.getExchangeOperator(params.network, params.copyAccountId);
    await operator.cancelOrders(params.items);
  }
}

function mapClearinghouseResponse(
  address: `0x${string}`,
  state: Awaited<ReturnType<HlInfoReader['getClearinghouseState']>>,
): AccountChainSnapshot {
  const totalMarginUsedUsdc = Number(state.marginSummary.totalMarginUsed);
  return {
    address,
    accountValueUsdc: Number(state.marginSummary.accountValue),
    withdrawableUsdc: Number(state.withdrawable),
    ...(Number.isFinite(totalMarginUsedUsdc) && totalMarginUsedUsdc >= 0
      ? { totalMarginUsedUsdc }
      : {}),
    positions: state.assetPositions
      .map((ap) => {
        const marginUsedUsdc = Number(ap.position.marginUsed);
        const positionValueUsdc = Number(ap.position.positionValue);
        const unrealizedPnlUsdc = Number(ap.position.unrealizedPnl);
        return {
          coin: ap.position.coin,
          szi: Number(ap.position.szi),
          entryPx: Number(ap.position.entryPx ?? 0),
          leverageValue: Number(ap.position.leverage.value ?? 1),
          ...(Number.isFinite(marginUsedUsdc) && marginUsedUsdc >= 0 ? { marginUsedUsdc } : {}),
          ...(Number.isFinite(positionValueUsdc) && positionValueUsdc >= 0
            ? { positionValueUsdc }
            : {}),
          ...(Number.isFinite(unrealizedPnlUsdc) ? { unrealizedPnlUsdc } : {}),
        };
      })
      .filter((p) => p.szi !== 0),
    timeMs: state.time,
  };
}

function parseOrderResponseStatus(res: OrderResponse): {
  status: OrderStatus;
  hlOid: number | null;
  filledSz: string;
  avgPx: string;
  errorMessage: string | null;
} {
  const first = res.response.data.statuses[0];
  if (!first) {
    return {
      status: 'rejected',
      hlOid: null,
      filledSz: '0',
      avgPx: '0',
      errorMessage: 'HL 未返回订单状态',
    };
  }
  if (typeof first === 'string') {
    return {
      status: 'submitted',
      hlOid: null,
      filledSz: '0',
      avgPx: '0',
      errorMessage: null,
    };
  }
  if ('filled' in first) {
    return {
      status: 'filled',
      hlOid: first.filled.oid,
      filledSz: first.filled.totalSz,
      avgPx: first.filled.avgPx,
      errorMessage: null,
    };
  }
  if ('resting' in first) {
    return {
      status: 'resting',
      hlOid: first.resting.oid,
      filledSz: '0',
      avgPx: '0',
      errorMessage: null,
    };
  }
  if ('error' in first) {
    return {
      status: 'rejected',
      hlOid: null,
      filledSz: '0',
      avgPx: '0',
      errorMessage: first.error,
    };
  }
  return {
    status: 'canceled',
    hlOid: null,
    filledSz: '0',
    avgPx: '0',
    errorMessage: '未知订单状态',
  };
}

/** 仅对网络超时、429、502/503/504 及 HTML 错误页做最多 2 次退避重试（绝不重试业务拒单） */
async function withTransientRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        /502|503|504|429|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed|<html/i.test(msg);
      if (!isTransient || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    }
  }
}
