import type { ExecutionNetwork, HlAccountState, HlPositionSnapshot } from "../types/terminal.js";
import { isFullEthAddress } from "./format.js";

const HL_INFO_ENDPOINTS: Record<ExecutionNetwork, string> = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info",
};

const HL_TIMEOUT_MS = 6000;

export function networkToProtoEnum(network: ExecutionNetwork): string {
  return network === "mainnet" ? "NETWORK_MODE_MAINNET" : "NETWORK_MODE_TESTNET";
}

export function protoEnumToNetwork(raw: string | undefined): ExecutionNetwork | null {
  const up = (raw ?? "").toUpperCase();
  if (up.includes("MAINNET")) return "mainnet";
  if (up.includes("TESTNET")) return "testnet";
  return null;
}

function toFiniteNumber(val: unknown): number {
  const num = typeof val === "number" ? val : Number(val);
  return Number.isFinite(num) ? num : 0;
}

interface RawClearinghouseState {
  marginSummary?: {
    accountValue?: string;
    totalMarginUsed?: string;
  };
  withdrawable?: string;
  assetPositions?: Array<{
    position?: {
      coin?: string;
      szi?: string;
      entryPx?: string;
      positionValue?: string;
      unrealizedPnl?: string;
      liquidationPx?: string | null;
      leverage?: { value?: number | string };
    };
  }>;
}

interface RawSpotClearinghouseState {
  balances?: Array<{
    coin?: string;
    total?: string;
  }>;
}

async function postHlInfo<T>(network: ExecutionNetwork, body: Record<string, unknown>): Promise<T> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), HL_TIMEOUT_MS);
  try {
    const res = await fetch(HL_INFO_ENDPOINTS[network], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Hyperliquid ${network} /info 返回 ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function parseHlAccountState(
  network: ExecutionNetwork,
  address: string,
  clearinghouse: RawClearinghouseState,
  spot: RawSpotClearinghouseState,
): HlAccountState {
  const spotUsdcEntry = spot.balances?.find((b) => (b.coin ?? "").toUpperCase() === "USDC");
  const spotUsdc = toFiniteNumber(spotUsdcEntry?.total);
  const perpAccountValue = toFiniteNumber(clearinghouse.marginSummary?.accountValue);
  const totalMarginUsed = toFiniteNumber(clearinghouse.marginSummary?.totalMarginUsed);
  const withdrawable = toFiniteNumber(clearinghouse.withdrawable);

  const positions: HlPositionSnapshot[] = [];
  let unrealizedPnl = 0;

  for (const wrapper of clearinghouse.assetPositions ?? []) {
    const pos = wrapper.position;
    if (!pos?.coin) {
      continue;
    }
    const rawSzi = toFiniteNumber(pos.szi);
    if (rawSzi === 0) {
      continue;
    }
    const upnl = toFiniteNumber(pos.unrealizedPnl);
    unrealizedPnl += upnl;
    const liqRaw = pos.liquidationPx;
    const liqParsed =
      liqRaw !== null && liqRaw !== undefined && liqRaw !== "" ? Number(liqRaw) : NaN;
    const levParsed = pos.leverage?.value !== undefined ? Number(pos.leverage.value) : NaN;

    positions.push({
      coin: pos.coin,
      side: rawSzi > 0 ? "LONG" : "SHORT",
      size: Math.abs(rawSzi),
      entryPx: toFiniteNumber(pos.entryPx),
      positionValue: Math.abs(toFiniteNumber(pos.positionValue)),
      unrealizedPnl: upnl,
      liquidationPx: Number.isFinite(liqParsed) && liqParsed > 0 ? liqParsed : null,
      leverage: Number.isFinite(levParsed) && levParsed > 0 ? levParsed : null,
    });
  }

  return {
    address,
    network,
    spotUsdc,
    perpAccountValue,
    totalUsdc: spotUsdc + perpAccountValue,
    withdrawable,
    totalMarginUsed,
    unrealizedPnl,
    positions,
    updatedAtMs: Date.now(),
  };
}

export async function fetchHlAccountState(
  network: ExecutionNetwork,
  address: string,
): Promise<HlAccountState> {
  const normalized = address.trim();
  if (!isFullEthAddress(normalized)) {
    throw new Error(`地址格式无效：${address}`);
  }
  const [clearinghouse, spot] = await Promise.all([
    postHlInfo<RawClearinghouseState>(network, {
      type: "clearinghouseState",
      user: normalized,
    }),
    postHlInfo<RawSpotClearinghouseState>(network, {
      type: "spotClearinghouseState",
      user: normalized,
    }),
  ]);
  return parseHlAccountState(network, normalized, clearinghouse, spot);
}

/**
 * 并行查询指定网络下多个地址的 Hyperliquid 真实链上余额与实时持仓。
 * 单地址失败时记录 error 字段，绝不静默吞错。
 */
export async function fetchHlAccountStates(
  network: ExecutionNetwork,
  addresses: readonly (string | undefined | null)[],
): Promise<Record<string, HlAccountState>> {
  const unique = Array.from(
    new Set(
      addresses
        .map((a) => (a ?? "").trim())
        .filter((a) => isFullEthAddress(a))
        .map((a) => a.toLowerCase()),
    ),
  );

  const results: Record<string, HlAccountState> = {};
  await Promise.all(
    unique.map(async (addr) => {
      try {
        results[addr] = await fetchHlAccountState(network, addr);
      } catch (err) {
        results[addr] = {
          address: addr,
          network,
          spotUsdc: 0,
          perpAccountValue: 0,
          totalUsdc: 0,
          withdrawable: 0,
          totalMarginUsed: 0,
          unrealizedPnl: 0,
          positions: [],
          updatedAtMs: Date.now(),
          error: err instanceof Error ? err.message : "查询链上余额失败",
        };
      }
    }),
  );
  return results;
}
