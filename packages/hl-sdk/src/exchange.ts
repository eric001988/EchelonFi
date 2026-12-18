import type { ExchangeClient, InfoClient } from '@nktkas/hyperliquid';
import type {
  ApproveAgentResponse,
  ApproveBuilderFeeResponse,
  CancelResponse,
  OrderResponse,
  SendAssetResponse,
} from '@nktkas/hyperliquid/api/exchange';
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import type { HlMetaResolver } from './config.js';

/** 1.0 固定 Builder Fee：50 * 0.1 bps = 5 bps = 0.05% */
export const BUILDER_FEE_TENTHS_BPS = 50 as const;
export const DEFAULT_MAX_BUILDER_FEE_RATE = '0.05%' as const;
export const MAX_AGENT_VALID_DAYS = 180 as const;

export interface SendAssetParams {
  destination: `0x${string}`;
  amount: string | number;
  /** 源 DEX："" 为默认 Perp DEX，"spot" 为现货 */
  sourceDex: string;
  /** 目标 DEX："" 为默认 Perp DEX，"spot" 为现货 */
  destinationDex: string;
  /** 可选自定义 token 标识（不传则自动从 spotMeta 解析 USDC:<tokenId>） */
  token?: string;
  fromSubAccount?: `0x${string}` | '';
}

export interface ApproveAgentParams {
  agentAddress: `0x${string}`;
  /** 基础名称（最终会按 HL 规范拼接 " valid_until <ms>"） */
  baseName?: string;
  /** 有效期天数（1–180 天，默认 30 天） */
  validDays?: number;
  /** 或直接指定过期毫秒时间戳 */
  validUntilMs?: number;
}

export interface ApproveBuilderFeeParams {
  builder: `0x${string}`;
  maxFeeRate?: `${string}%`;
}

export interface PlaceIocOrderParams {
  coin: string;
  isBuy: boolean;
  px: number | string;
  sz: number | string;
  reduceOnly?: boolean;
  cloid?: `0x${string}`;
  builder?: {
    b: `0x${string}`;
    f?: number;
  };
}

export interface PlaceStopLossOrderParams {
  coin: string;
  /** 平多用 false（卖出止损），平空用 true（买入止损） */
  isBuy: boolean;
  triggerPx: number | string;
  /** 保护限价（isMarket=true 时 HL 仍要求提供合理滑点限价） */
  limitPx: number | string;
  sz: number | string;
  isMarket?: boolean;
  reduceOnly?: boolean;
  cloid?: `0x${string}`;
}

export interface CancelOrderItem {
  coin: string;
  oid: number;
}

/** Hyperliquid 交易与授权封装（动态元数据 + unifiedAccount 兼容） */
export class HlExchangeOperator {
  private readonly exchange: ExchangeClient;
  private readonly info: InfoClient;
  private readonly metaResolver: HlMetaResolver;

  constructor(exchange: ExchangeClient, info: InfoClient, metaResolver: HlMetaResolver) {
    this.exchange = exchange;
    this.info = info;
    this.metaResolver = metaResolver;
  }

  /**
   * 资产划转（统一使用 sendAsset，兼容 unifiedAccount / portfolioMargin 与普通账户）
   */
  async sendAsset(params: SendAssetParams): Promise<SendAssetResponse> {
    const token = params.token ?? (await this.metaResolver.getUsdcSpotTokenId());
    return this.exchange.sendAsset({
      destination: params.destination,
      sourceDex: params.sourceDex,
      destinationDex: params.destinationDex,
      token,
      amount: String(params.amount),
      fromSubAccount: params.fromSubAccount ?? '',
    });
  }

  /**
   * 通用 USDC 划转：自动检测源账户与目标账户 abstraction，统一走 sendAsset 防止 unifiedAccount 报错
   */
  async transferUsdcCompatible(params: {
    sourceAddress: `0x${string}`;
    destinationAddress: `0x${string}`;
    amount: string | number;
    preferSourcePerp?: boolean;
    preferDestPerp?: boolean;
  }): Promise<SendAssetResponse> {
    const [srcAbs, dstAbs] = await Promise.all([
      this.info.userAbstraction({ user: params.sourceAddress }),
      this.info.userAbstraction({ user: params.destinationAddress }),
    ]);

    const srcUnified = srcAbs === 'unifiedAccount' || srcAbs === 'portfolioMargin';
    const dstUnified = dstAbs === 'unifiedAccount' || dstAbs === 'portfolioMargin';

    const sourceDex = srcUnified ? 'spot' : params.preferSourcePerp === false ? 'spot' : '';
    const destinationDex = dstUnified ? 'spot' : params.preferDestPerp === false ? 'spot' : '';

    return this.sendAsset({
      destination: params.destinationAddress,
      sourceDex,
      destinationDex,
      amount: params.amount,
    });
  }

  /**
   * 授权 API 钱包并强制附带 valid_until 有效期（最长 180 天）
   */
  async approveAgent(params: ApproveAgentParams): Promise<{
    response: ApproveAgentResponse;
    agentName: string;
    validUntilMs: number;
  }> {
    const days = params.validDays ?? 30;
    if (days < 1 || days > MAX_AGENT_VALID_DAYS) {
      throw new Error(`API 钱包有效期必须在 1–${MAX_AGENT_VALID_DAYS} 天之间，当前为 ${days}`);
    }
    const maxValidUntilMs = Date.now() + MAX_AGENT_VALID_DAYS * 24 * 60 * 60 * 1000;
    const validUntilMs = params.validUntilMs ?? Date.now() + days * 24 * 60 * 60 * 1000;
    if (validUntilMs > maxValidUntilMs) {
      throw new Error(`validUntilMs 超过协议允许的 ${MAX_AGENT_VALID_DAYS} 天上限`);
    }

    const baseName = (params.baseName ?? 'echelon').trim();
    const agentName = `${baseName} valid_until ${validUntilMs}`;

    const response = await this.exchange.approveAgent({
      agentAddress: params.agentAddress,
      agentName,
    });

    return { response, agentName, validUntilMs };
  }

  /**
   * 批准 Builder Fee（默认 0.05%）
   */
  async approveBuilderFee(params: ApproveBuilderFeeParams): Promise<ApproveBuilderFeeResponse> {
    return this.exchange.approveBuilderFee({
      builder: params.builder,
      maxFeeRate: params.maxFeeRate ?? DEFAULT_MAX_BUILDER_FEE_RATE,
    });
  }

  /**
   * 下达立即成交限价单（IOC），自动按币种 szDecimals 格式化价格与数量并可选附加 Builder 参数
   */
  async placeIocOrder(params: PlaceIocOrderParams): Promise<OrderResponse> {
    const asset = await this.metaResolver.resolveAsset(params.coin);
    const formattedPx = formatPrice(params.px, asset.szDecimals, 'perp');
    const formattedSz = formatSize(params.sz, asset.szDecimals);

    return this.exchange.order({
      orders: [
        {
          a: asset.assetIndex,
          b: params.isBuy,
          p: formattedPx,
          s: formattedSz,
          r: params.reduceOnly ?? false,
          t: { limit: { tif: 'Ioc' } },
          ...(params.cloid ? { c: params.cloid } : {}),
        },
      ],
      grouping: 'na',
      ...(params.builder
        ? {
            builder: {
              b: params.builder.b,
              f: params.builder.f ?? BUILDER_FEE_TENTHS_BPS,
            },
          }
        : {}),
    });
  }

  /**
   * 挂出原生触发止损单（Stop Loss，默认 reduceOnly=true）
   */
  async placeStopLossOrder(params: PlaceStopLossOrderParams): Promise<OrderResponse> {
    const asset = await this.metaResolver.resolveAsset(params.coin);
    const formattedTriggerPx = formatPrice(params.triggerPx, asset.szDecimals, 'perp');
    const formattedLimitPx = formatPrice(params.limitPx, asset.szDecimals, 'perp');
    const formattedSz = formatSize(params.sz, asset.szDecimals);

    return this.exchange.order({
      orders: [
        {
          a: asset.assetIndex,
          b: params.isBuy,
          p: formattedLimitPx,
          s: formattedSz,
          r: params.reduceOnly ?? true,
          t: {
            trigger: {
              isMarket: params.isMarket ?? true,
              triggerPx: formattedTriggerPx,
              tpsl: 'sl',
            },
          },
          ...(params.cloid ? { c: params.cloid } : {}),
        },
      ],
      grouping: 'na',
    });
  }

  /**
   * 批量撤单（按币种名自动解析 assetIndex）
   */
  async cancelOrders(items: CancelOrderItem[]): Promise<CancelResponse> {
    const cancels = await Promise.all(
      items.map(async (item) => {
        const asset = await this.metaResolver.resolveAsset(item.coin);
        return {
          a: asset.assetIndex,
          o: item.oid,
        };
      }),
    );
    return this.exchange.cancel({ cancels });
  }
}
