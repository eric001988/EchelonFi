import type {
  ClearinghouseStateResponse,
  HlTrade,
  HlUserFill,
  MetaAndAssetCtxsResponse,
  SelectedTrader,
  TopCoinInfo,
} from './types.js';

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const HL_LEADERBOARD_URL = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';

async function postInfo<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch(HL_INFO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`HL info API HTTP ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

export async function fetchTopPerpCoins(limit = 30): Promise<TopCoinInfo[]> {
  const [meta, ctxs] = await postInfo<MetaAndAssetCtxsResponse>({
    type: 'metaAndAssetCtxs',
  });
  const coins: TopCoinInfo[] = [];
  for (let i = 0; i < meta.universe.length; i += 1) {
    const asset = meta.universe[i];
    const ctx = ctxs[i];
    if (!asset || !ctx || asset.isDelisted) continue;
    const dayNtlVlm = Number(ctx.dayNtlVlm);
    if (!Number.isFinite(dayNtlVlm)) continue;
    coins.push({
      coin: asset.name,
      szDecimals: asset.szDecimals,
      dayNtlVlm,
    });
  }
  coins.sort((a, b) => b.dayNtlVlm - a.dayNtlVlm);
  return coins.slice(0, limit);
}

export async function fetchLeaderboardDayVlm(): Promise<Map<string, number>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const map = new Map<string, number>();

  try {
    const res = await fetch(HL_LEADERBOARD_URL, {
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HL leaderboard HTTP ${res.status}`);
    }
    if (!res.body) return map;

    // leaderboard 文件体积很大，流式只读取前 ~400KB（足够覆盖头部数十位顶级交易员）后主动中断连接
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const maxBytes = 400_000;
    let totalBytes = 0;

    while (totalBytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      totalBytes += value.byteLength;
      buffer += decoder.decode(value, { stream: true });
      if (totalBytes >= maxBytes) {
        controller.abort();
        break;
      }
    }

    const blocks = buffer.split('"ethAddress":');
    for (let i = 1; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (!block) continue;
      const addrMatch = /^\s*"(0x[0-9a-fA-F]{40})"/.exec(block);
      const dayVlmMatch = /"day",\s*\{[^}]*?"vlm":\s*"([0-9.eE+-]+)"/.exec(block);
      const addr = addrMatch?.[1]?.toLowerCase();
      const vlm = Number(dayVlmMatch?.[1]);
      if (addr && Number.isFinite(vlm)) {
        map.set(addr, vlm);
      }
    }
    return map;
  } catch (err) {
    if (map.size > 0) return map;
    if (err instanceof Error && err.name === 'AbortError') {
      return map;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRecentTrades(coin: string): Promise<HlTrade[]> {
  return postInfo<HlTrade[]>({ type: 'recentTrades', coin });
}

export async function fetchUserFills(user: string): Promise<HlUserFill[]> {
  return postInfo<HlUserFill[]>({ type: 'userFills', user });
}

export async function fetchClearinghouseState(
  user: string,
): Promise<ClearinghouseStateResponse> {
  return postInfo<ClearinghouseStateResponse>({
    type: 'clearinghouseState',
    user,
  });
}

export async function selectActiveAddresses(
  topCoins: readonly TopCoinInfo[],
  targetCount = 4,
): Promise<SelectedTrader[]> {
  const topCoinSet = new Set(topCoins.map((c) => c.coin));
  const sampleCoins = topCoins.slice(0, 5).map((c) => c.coin);

  const [leaderboardVlm, recentLists] = await Promise.all([
    fetchLeaderboardDayVlm().catch(() => new Map<string, number>()),
    Promise.all(sampleCoins.map((coin) => fetchRecentTrades(coin).catch(() => []))),
  ]);

  const recentHits = new Map<string, number>();
  for (const trades of recentLists) {
    for (const t of trades) {
      if (!Array.isArray(t.users)) continue;
      for (const addr of t.users) {
        const lower = addr.toLowerCase();
        recentHits.set(lower, (recentHits.get(lower) ?? 0) + 1);
      }
    }
  }

  // 汇总候选池：优先“leaderboard 上日成交额高且最近在成交”，再补充最近成交最活跃者与 leaderboard Top 10
  const candidateScores = new Map<string, { dayVlm: number; hits: number }>();
  for (const [addr, hits] of recentHits.entries()) {
    candidateScores.set(addr, { dayVlm: leaderboardVlm.get(addr) ?? 0, hits });
  }
  const topLb = [...leaderboardVlm.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);
  for (const [addr, dayVlm] of topLb) {
    if (!candidateScores.has(addr)) {
      candidateScores.set(addr, { dayVlm, hits: 0 });
    }
  }

  const rankedCandidates = [...candidateScores.entries()]
    .sort((a, b) => {
      // 既在 leaderboard 且近期活跃者优先，其次按近期命中次数和日成交额排序
      const aBoth = a[1].dayVlm > 0 && a[1].hits > 0 ? 1 : 0;
      const bBoth = b[1].dayVlm > 0 && b[1].hits > 0 ? 1 : 0;
      if (aBoth !== bBoth) return bBoth - aBoth;
      if (a[1].hits !== b[1].hits) return b[1].hits - a[1].hits;
      return b[1].dayVlm - a[1].dayVlm;
    })
    .slice(0, 15);

  const now = Date.now();
  const fiveMinAgo = now - 5 * 60_000;

  const probed = await Promise.all(
    rankedCandidates.map(async ([addr, info]): Promise<SelectedTrader | null> => {
      try {
        const fills = await fetchUserFills(addr);
        const recentPerpFills = fills.filter(
          (f) => f.time >= fiveMinAgo && topCoinSet.has(f.coin),
        ).length;
        const source: SelectedTrader['source'] =
          info.dayVlm > 0 && info.hits > 0
            ? 'leaderboard+recent'
            : info.hits > 0
              ? 'recent'
              : 'leaderboard';
        return {
          address: addr,
          source,
          dayVlmUsd: info.dayVlm,
          recentTradeHits: info.hits,
          fillsLast5Min: recentPerpFills,
        };
      } catch {
        return null;
      }
    }),
  );

  const valid = probed.filter((x): x is SelectedTrader => x !== null);
  // 优先选最近 5 分钟 Top 30 永续成交最活跃的地址，若出现相同优先 leaderboard+recent
  valid.sort((a, b) => {
    const aActive = a.fillsLast5Min >= 5 ? 1 : 0;
    const bActive = b.fillsLast5Min >= 5 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (a.source === 'leaderboard+recent' && b.source !== 'leaderboard+recent') {
      return -1;
    }
    if (b.source === 'leaderboard+recent' && a.source !== 'leaderboard+recent') {
      return 1;
    }
    return b.fillsLast5Min - a.fillsLast5Min || b.recentTradeHits - a.recentTradeHits;
  });

  return valid.slice(0, targetCount);
}
