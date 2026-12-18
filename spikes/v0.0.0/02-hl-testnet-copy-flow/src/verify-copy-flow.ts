import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";

const ENV_PATH = "/Users/qwusr/Documents/EchelonFi/env";
const TMP_KEYS_PATH = path.resolve(process.cwd(), ".tmp-test-keys.json");
const TARGET_COIN = "ETH";
const TARGET_NOTIONAL_USDC = 20;
const BUILDER_FEE_TENTHS_BPS = 50; // 50 * 0.1 bps = 5 bps = 0.05%
const MAX_BUILDER_FEE_RATE = "0.05%";
const AGENT_A_BASE_NAME = "echelon_a";
const AGENT_B_BASE_NAME = "echelon_b";

interface StoredKeyPair {
  address: `0x${string}`;
  privateKey: `0x${string}`;
}

interface TempKeysStore {
  createdAt: string;
  builder: StoredKeyPair;
  copyA: StoredKeyPair;
  copyB: StoredKeyPair;
}

function maskAddress(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

function normalizePrivateKey(raw: string): `0x${string}` {
  const trimmed = raw.trim();
  return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRandomKeyPair(): StoredKeyPair {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  return { address: account.address, privateKey };
}

function loadOrCreateTempKeys(): TempKeysStore {
  if (fs.existsSync(TMP_KEYS_PATH)) {
    const parsed = JSON.parse(fs.readFileSync(TMP_KEYS_PATH, "utf8")) as TempKeysStore;
    if (parsed.builder?.privateKey && parsed.copyA?.privateKey && parsed.copyB?.privateKey) {
      return parsed;
    }
  }
  const store: TempKeysStore = {
    createdAt: new Date().toISOString(),
    builder: createRandomKeyPair(),
    copyA: createRandomKeyPair(),
    copyB: createRandomKeyPair(),
  };
  fs.writeFileSync(TMP_KEYS_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
  return store;
}

async function getSpotUsdcBalance(info: InfoClient, user: `0x${string}`): Promise<number> {
  const spot = await info.spotClearinghouseState({ user });
  const usdc = spot.balances.find((b) => b.coin === "USDC");
  return usdc ? Number(usdc.total) : 0;
}

async function getPerpSummary(info: InfoClient, user: `0x${string}`) {
  const state = await info.clearinghouseState({ user });
  return {
    accountValue: Number(state.marginSummary.accountValue),
    withdrawable: Number(state.withdrawable),
    positions: state.assetPositions
      .map((p) => p.position)
      .filter((p) => Number(p.szi) !== 0),
  };
}

function getOrderStatusSummary(
  statuses: Array<
    | { resting: { oid: number } }
    | { filled: { totalSz: string; avgPx: string; oid: number } }
    | { error: string }
    | "waitingForFill"
    | "waitingForTrigger"
  >,
): string {
  const first = statuses[0];
  if (!first) return "empty";
  if (typeof first === "string") return first;
  if ("filled" in first) {
    return `filled(oid=${first.filled.oid}, sz=${first.filled.totalSz}, avgPx=${first.filled.avgPx})`;
  }
  if ("resting" in first) {
    return `resting(oid=${first.resting.oid})`;
  }
  if ("error" in first) {
    return `error(${first.error})`;
  }
  return "unknown";
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

async function main(): Promise<void> {
  dotenv.config({ path: ENV_PATH });
  const rawMasterKey = process.env.dev_wallet_private_key;
  if (!rawMasterKey) {
    throw new Error(`未在 ${ENV_PATH} 中找到 dev_wallet_private_key`);
  }

  const masterAccount = privateKeyToAccount(normalizePrivateKey(rawMasterKey));
  const transport = new HttpTransport({ isTestnet: true });
  const info = new InfoClient({ transport });
  const masterExchange = new ExchangeClient({ transport, wallet: masterAccount });

  console.log("=== Step 1 & 2: 主测试账户余额与测试网动态元数据 ===");
  const [masterSpotBefore, masterPerpBefore, masterAbstraction, meta, spotMeta, mids] =
    await Promise.all([
      getSpotUsdcBalance(info, masterAccount.address),
      getPerpSummary(info, masterAccount.address),
      info.userAbstraction({ user: masterAccount.address }),
      info.meta(),
      info.spotMeta(),
      info.allMids(),
    ]);

  console.log(`主测试地址: ${maskAddress(masterAccount.address)} (abstraction=${masterAbstraction})`);
  console.log(
    `主账户初始余额 -> Spot USDC: ${masterSpotBefore.toFixed(6)}, Perp accountValue: ${masterPerpBefore.accountValue.toFixed(6)}`,
  );

  const assetIndex = meta.universe.findIndex((u) => u.name === TARGET_COIN);
  if (assetIndex < 0) {
    throw new Error(`测试网 meta 中未找到币种 ${TARGET_COIN}`);
  }
  const assetMeta = meta.universe[assetIndex];
  if (!assetMeta) {
    throw new Error(`无法读取 ${TARGET_COIN} 元数据`);
  }
  const midPxStr = mids[TARGET_COIN];
  if (!midPxStr) {
    throw new Error(`allMids 中未找到 ${TARGET_COIN} 中间价`);
  }
  const midPx = Number(midPxStr);

  const btcIndex = meta.universe.findIndex((u) => u.name === "BTC");
  const btcMeta = btcIndex >= 0 ? meta.universe[btcIndex] : undefined;
  const usdcToken = spotMeta.tokens.find((t) => t.name === "USDC");
  if (!usdcToken) {
    throw new Error("spotMeta 中未找到 USDC token 信息");
  }
  const usdcSpotTokenId = `USDC:${usdcToken.tokenId}`;

  console.log(
    `动态元数据 -> BTC(index=${btcIndex}, szDecimals=${btcMeta?.szDecimals ?? "N/A"}, mid=${mids["BTC"] ?? "N/A"}), ${TARGET_COIN}(index=${assetIndex}, szDecimals=${assetMeta.szDecimals}, mid=${midPx})`,
  );

  console.log("\n=== Step 3: 生成临时测试账户并注资/划转至永续账户 ===");
  const tempKeys = loadOrCreateTempKeys();
  const builderWallet = privateKeyToAccount(tempKeys.builder.privateKey);
  const walletA = privateKeyToAccount(tempKeys.copyA.privateKey);
  const walletB = privateKeyToAccount(tempKeys.copyB.privateKey);

  const builderExchange = new ExchangeClient({ transport, wallet: builderWallet });
  const exchangeA = new ExchangeClient({ transport, wallet: walletA });
  const exchangeB = new ExchangeClient({ transport, wallet: walletB });

  console.log(
    `测试地址(脱敏) -> Builder: ${maskAddress(builderWallet.address)}, A: ${maskAddress(walletA.address)}, B: ${maskAddress(walletB.address)}`,
  );

  const ensureFundedToPerp = async (
    label: string,
    targetWallet: typeof builderWallet,
    targetExchange: ExchangeClient,
    targetSendAmount: number,
    minPerpExpected: number,
  ) => {
    let perp = await getPerpSummary(info, targetWallet.address);
    let spot = await getSpotUsdcBalance(info, targetWallet.address);
    const targetAbs = await info.userAbstraction({ user: targetWallet.address });

    if (perp.accountValue < minPerpExpected && spot < minPerpExpected) {
      if (masterAbstraction === "unifiedAccount" || masterAbstraction === "portfolioMargin") {
        // Unified Account 下禁用 spotSend/usdClassTransfer，需使用 sendAsset 直接跨账户转至目标 Perp DEX ("")
        console.log(
          `向 ${label}(${maskAddress(targetWallet.address)}, abs=${targetAbs}) sendAsset 转入 ${targetSendAmount} USDC (spot -> perp)...`,
        );
        await masterExchange.sendAsset({
          destination: targetWallet.address,
          sourceDex: "spot",
          destinationDex: "",
          token: usdcSpotTokenId,
          amount: String(targetSendAmount),
        });
      } else {
        console.log(`向 ${label}(${maskAddress(targetWallet.address)}) spotSend 转入 ${targetSendAmount} USDC...`);
        await masterExchange.spotSend({
          destination: targetWallet.address,
          token: usdcSpotTokenId,
          amount: String(targetSendAmount),
        });
      }
      await sleep(1200);
      spot = await getSpotUsdcBalance(info, targetWallet.address);
      perp = await getPerpSummary(info, targetWallet.address);
      console.log(
        `${label} 到账后 -> Spot: ${spot.toFixed(6)} USDC, Perp: ${perp.accountValue.toFixed(6)} USDC`,
      );
    }

    if (spot >= 1 && perp.accountValue < minPerpExpected) {
      const transferAmt = Math.floor(spot * 1e6) / 1e6;
      console.log(`${label} 将 ${transferAmt} USDC 从 Spot 划转至 Perp...`);
      await targetExchange.usdClassTransfer({
        amount: String(transferAmt),
        toPerp: true,
      });
      await sleep(1000);
      perp = await getPerpSummary(info, targetWallet.address);
    }

    console.log(`${label} Perp 就绪余额: ${perp.accountValue.toFixed(6)} USDC`);
    return perp;
  };

  await ensureFundedToPerp("Builder", builderWallet, builderExchange, 120, 100);
  await ensureFundedToPerp("AccountA", walletA, exchangeA, 60, 50);
  await ensureFundedToPerp("AccountB", walletB, exchangeB, 60, 50);

  const builderPerpBeforeTrade = await getPerpSummary(info, builderWallet.address);
  const builderReferralBefore = await info.referral({ user: builderWallet.address });
  console.log(
    `开仓前 Builder 状态 -> Perp: ${builderPerpBeforeTrade.accountValue.toFixed(6)}, builderRewards: ${builderReferralBefore.builderRewards}, unclaimedRewards: ${builderReferralBefore.unclaimedRewards}`,
  );

  console.log("\n=== Step 4: 为 A/B 授权全新 API 钱包 (30天 valid_until) 与 0.05% Builder Fee ===");
  const agentAKey = createRandomKeyPair();
  const agentBKey = createRandomKeyPair();
  const agentAWallet = privateKeyToAccount(agentAKey.privateKey);
  const agentBWallet = privateKeyToAccount(agentBKey.privateKey);
  const validUntilMs = Date.now() + 30 * 24 * 60 * 60 * 1000;

  await exchangeA.approveAgent({
    agentAddress: agentAWallet.address,
    agentName: `${AGENT_A_BASE_NAME} valid_until ${validUntilMs}`,
  });
  await exchangeA.approveBuilderFee({
    builder: builderWallet.address,
    maxFeeRate: MAX_BUILDER_FEE_RATE,
  });

  await exchangeB.approveAgent({
    agentAddress: agentBWallet.address,
    agentName: `${AGENT_B_BASE_NAME} valid_until ${validUntilMs}`,
  });
  await exchangeB.approveBuilderFee({
    builder: builderWallet.address,
    maxFeeRate: MAX_BUILDER_FEE_RATE,
  });
  await sleep(800);

  const [agentsA, agentsB, maxFeeA, maxFeeB] = await Promise.all([
    info.extraAgents({ user: walletA.address }),
    info.extraAgents({ user: walletB.address }),
    info.maxBuilderFee({ user: walletA.address, builder: builderWallet.address }),
    info.maxBuilderFee({ user: walletB.address, builder: builderWallet.address }),
  ]);

  console.log(
    `A 授权结果 -> extraAgents=${JSON.stringify(agentsA.map((x) => ({ addr: maskAddress(x.address), name: x.name, validUntil: x.validUntil })))}, maxBuilderFee=${maxFeeA}`,
  );
  console.log(
    `B 授权结果 -> extraAgents=${JSON.stringify(agentsB.map((x) => ({ addr: maskAddress(x.address), name: x.name, validUntil: x.validUntil })))}, maxBuilderFee=${maxFeeB}`,
  );

  const agentAExchange = new ExchangeClient({ transport, wallet: agentAWallet });
  const agentBExchange = new ExchangeClient({ transport, wallet: agentBWallet });

  console.log("\n=== Step 5: 双账户同币种反向 IOC 开仓 (附带 builder f=50) ===");
  const book = await info.l2Book({ coin: TARGET_COIN });
  const bestBid = Number(book?.levels[0][0]?.px ?? midPx);
  const bestAsk = Number(book?.levels[1][0]?.px ?? midPx);
  const orderSizeStr = formatSize(TARGET_NOTIONAL_USDC / midPx, assetMeta.szDecimals);
  const buyLimitPx = formatPrice(bestAsk * 1.03, assetMeta.szDecimals, "perp");
  const sellLimitPx = formatPrice(bestBid * 0.97, assetMeta.szDecimals, "perp");

  const tradeStartTime = Date.now() - 1000;
  const [openResA, openResB] = await Promise.all([
    agentAExchange.order({
      orders: [
        {
          a: assetIndex,
          b: true,
          p: buyLimitPx,
          s: orderSizeStr,
          r: false,
          t: { limit: { tif: "Ioc" } },
        },
      ],
      grouping: "na",
      builder: { b: builderWallet.address, f: BUILDER_FEE_TENTHS_BPS },
    }),
    agentBExchange.order({
      orders: [
        {
          a: assetIndex,
          b: false,
          p: sellLimitPx,
          s: orderSizeStr,
          r: false,
          t: { limit: { tif: "Ioc" } },
        },
      ],
      grouping: "na",
      builder: { b: builderWallet.address, f: BUILDER_FEE_TENTHS_BPS },
    }),
  ]);

  console.log(`A 多单下单结果: ${getOrderStatusSummary(openResA.response.data.statuses)}`);
  console.log(`B 空单下单结果: ${getOrderStatusSummary(openResB.response.data.statuses)}`);
  await sleep(1000);

  console.log("\n=== Step 6: 核对反向持仓互不抵消、挂原生止损单、撤单并平净 ===");
  const [stateA, stateB] = await Promise.all([
    getPerpSummary(info, walletA.address),
    getPerpSummary(info, walletB.address),
  ]);
  const posA = stateA.positions.find((p) => p.coin === TARGET_COIN);
  const posB = stateB.positions.find((p) => p.coin === TARGET_COIN);
  console.log(`A 持仓: ${posA ? `szi=${posA.szi}, entryPx=${posA.entryPx}` : "无"}`);
  console.log(`B 持仓: ${posB ? `szi=${posB.szi}, entryPx=${posB.entryPx}` : "无"}`);
  if (!posA || Number(posA.szi) <= 0 || !posB || Number(posB.szi) >= 0) {
    throw new Error("未能确认 A 多 B 空反向独立持仓");
  }

  const latestMids = await info.allMids();
  const curMid = Number(latestMids[TARGET_COIN] ?? midPx);
  const slTriggerPx = formatPrice(curMid * 0.92, assetMeta.szDecimals, "perp");
  const slLimitPx = formatPrice(curMid * 0.88, assetMeta.szDecimals, "perp");
  const slSize = formatSize(Math.abs(Number(posA.szi)), assetMeta.szDecimals);

  const slOrderRes = await agentAExchange.order({
    orders: [
      {
        a: assetIndex,
        b: false,
        p: slLimitPx,
        s: slSize,
        r: true,
        t: {
          trigger: {
            isMarket: true,
            triggerPx: slTriggerPx,
            tpsl: "sl",
          },
        },
      },
    ],
    grouping: "na",
  });
  console.log(`A 原生止损下单结果: ${getOrderStatusSummary(slOrderRes.response.data.statuses)}`);

  await sleep(600);
  const [openOrdersA, frontendOrdersA] = await Promise.all([
    info.openOrders({ user: walletA.address }),
    info.frontendOpenOrders({ user: walletA.address }),
  ]);
  console.log(`A openOrders 数量: ${openOrdersA.length}, frontendOpenOrders 详情: ${JSON.stringify(frontendOrdersA.map((o) => ({ oid: o.oid, orderType: o.orderType, isTrigger: o.isTrigger, triggerPx: o.triggerPx, reduceOnly: o.reduceOnly, sz: o.sz })))}`);

  const slOrder = frontendOrdersA[0] ?? openOrdersA[0];
  if (!slOrder) {
    throw new Error("openOrders 中未找到刚挂出的原生止损单");
  }

  const cancelSlRes = await agentAExchange.cancel({
    cancels: [{ a: assetIndex, o: slOrder.oid }],
  });
  console.log(`撤回止损单结果: ${JSON.stringify(cancelSlRes.response.data.statuses)}`);
  await sleep(600);
  const openOrdersAfterCancel = await info.openOrders({ user: walletA.address });
  console.log(`撤单后 A openOrders 数量: ${openOrdersAfterCancel.length}`);

  const closeBook = await info.l2Book({ coin: TARGET_COIN });
  const closeBid = Number(closeBook?.levels[0][0]?.px ?? curMid);
  const closeAsk = Number(closeBook?.levels[1][0]?.px ?? curMid);
  const closePxA = formatPrice(closeBid * 0.97, assetMeta.szDecimals, "perp");
  const closePxB = formatPrice(closeAsk * 1.03, assetMeta.szDecimals, "perp");

  const [closeResA, closeResB] = await Promise.all([
    agentAExchange.order({
      orders: [
        {
          a: assetIndex,
          b: false,
          p: closePxA,
          s: formatSize(Math.abs(Number(posA.szi)), assetMeta.szDecimals),
          r: true,
          t: { limit: { tif: "Ioc" } },
        },
      ],
      grouping: "na",
    }),
    agentBExchange.order({
      orders: [
        {
          a: assetIndex,
          b: true,
          p: closePxB,
          s: formatSize(Math.abs(Number(posB.szi)), assetMeta.szDecimals),
          r: true,
          t: { limit: { tif: "Ioc" } },
        },
      ],
      grouping: "na",
    }),
  ]);
  console.log(`A 平仓结果: ${getOrderStatusSummary(closeResA.response.data.statuses)}`);
  console.log(`B 平仓结果: ${getOrderStatusSummary(closeResB.response.data.statuses)}`);
  await sleep(1000);

  const [stateAAfterClose, stateBAfterClose] = await Promise.all([
    getPerpSummary(info, walletA.address),
    getPerpSummary(info, walletB.address),
  ]);
  console.log(
    `平仓后持仓检查 -> A 持仓数=${stateAAfterClose.positions.length}, B 持仓数=${stateBAfterClose.positions.length}`,
  );

  console.log("\n=== Step 7: 核验 userFills 与 Builder 实收费用比例 ===");
  const [fillsA, fillsB, builderPerpAfterTrade, builderReferralAfter] = await Promise.all([
    info.userFills({ user: walletA.address }),
    info.userFills({ user: walletB.address }),
    getPerpSummary(info, builderWallet.address),
    info.referral({ user: builderWallet.address }),
  ]);

  const recentFills = [
    ...fillsA.filter((f) => f.time >= tradeStartTime).map((f) => ({ account: "A", ...f })),
    ...fillsB.filter((f) => f.time >= tradeStartTime).map((f) => ({ account: "B", ...f })),
  ];

  let builderOrderNotionalSum = 0;
  let builderFeeFieldSum = 0;
  for (const fill of recentFills) {
    const ntl = Number(fill.px) * Number(fill.sz);
    const bFee = fill.builderFee ? Number(fill.builderFee) : 0;
    if (fill.builderFee !== undefined && bFee > 0) {
      builderOrderNotionalSum += ntl;
      builderFeeFieldSum += bFee;
    }
    console.log(
      `Fill[${fill.account}] dir=${fill.dir} side=${fill.side} px=${fill.px} sz=${fill.sz} ntl=${ntl.toFixed(4)} fee=${fill.fee} builderFee=${fill.builderFee ?? "0"}`,
    );
  }

  const effectiveRate =
    builderOrderNotionalSum > 0 ? builderFeeFieldSum / builderOrderNotionalSum : 0;
  const builderPerpDelta = builderPerpAfterTrade.accountValue - builderPerpBeforeTrade.accountValue;
  const builderRewardsDelta =
    Number(builderReferralAfter.builderRewards) - Number(builderReferralBefore.builderRewards);
  const unclaimedDelta =
    Number(builderReferralAfter.unclaimedRewards) - Number(builderReferralBefore.unclaimedRewards);

  console.log(
    `Builder Fee 核验 -> 计费成交总名义价值=${builderOrderNotionalSum.toFixed(6)} USDC, userFills.builderFee 合计=${builderFeeFieldSum.toFixed(8)} USDC, 实测费率=${(effectiveRate * 100).toFixed(6)}% (理论 0.050000%)`,
  );
  console.log(
    `Builder 账户变化 -> Perp accountValue delta=${builderPerpDelta.toFixed(8)} USDC (${builderPerpBeforeTrade.accountValue.toFixed(6)} -> ${builderPerpAfterTrade.accountValue.toFixed(6)}), referral.builderRewards delta=${builderRewardsDelta.toFixed(8)}, referral.unclaimedRewards delta=${unclaimedDelta.toFixed(8)}`,
  );

  console.log("\n=== Step 8: 同 agentName 轮换为 agentA_v2，验证旧 agentA 立即被拒绝 ===");
  const agentAv2Key = createRandomKeyPair();
  const agentAv2Wallet = privateKeyToAccount(agentAv2Key.privateKey);
  const validUntilMsV2 = Date.now() + 30 * 24 * 60 * 60 * 1000;

  await exchangeA.approveAgent({
    agentAddress: agentAv2Wallet.address,
    agentName: `${AGENT_A_BASE_NAME} valid_until ${validUntilMsV2}`,
  });
  await sleep(800);

  const agentsAAfterRotate = await info.extraAgents({ user: walletA.address });
  console.log(
    `轮换后 A extraAgents: ${JSON.stringify(agentsAAfterRotate.map((x) => ({ addr: maskAddress(x.address), name: x.name, validUntil: x.validUntil })))}`,
  );

  let oldAgentRejected = false;
  let oldAgentRejectionMsg = "";
  try {
    const testPx = formatPrice(curMid * 0.92, assetMeta.szDecimals, "perp");
    const res = await agentAExchange.order({
      orders: [
        {
          a: assetIndex,
          b: true,
          p: testPx,
          s: orderSizeStr,
          r: false,
          t: { limit: { tif: "Gtc" } },
        },
      ],
      grouping: "na",
    });
    console.log(`警告：旧 agentA 未抛错，返回: ${JSON.stringify(res)}`);
  } catch (err) {
    oldAgentRejected = true;
    oldAgentRejectionMsg = formatError(err);
    console.log(`旧 agentA 下单被立即拒绝 -> 错误信息: ${oldAgentRejectionMsg}`);
  }
  if (!oldAgentRejected) {
    throw new Error("旧 agentA 未被拒绝，API 钱包轮换作废验证失败");
  }

  // 正向验证新 agentA_v2 可正常挂单并撤单
  const agentAv2Exchange = new ExchangeClient({ transport, wallet: agentAv2Wallet });
  const v2TestPx = formatPrice(curMid * 0.92, assetMeta.szDecimals, "perp");
  const v2OrderRes = await agentAv2Exchange.order({
    orders: [
      {
        a: assetIndex,
        b: true,
        p: v2TestPx,
        s: orderSizeStr,
        r: false,
        t: { limit: { tif: "Gtc" } },
      },
    ],
    grouping: "na",
  });
  const v2FirstStatus = v2OrderRes.response.data.statuses[0];
  console.log(`新 agentA_v2 挂单验证: ${getOrderStatusSummary(v2OrderRes.response.data.statuses)}`);
  if (v2FirstStatus && typeof v2FirstStatus === "object" && "resting" in v2FirstStatus) {
    const cancelV2 = await agentAv2Exchange.cancel({
      cancels: [{ a: assetIndex, o: v2FirstStatus.resting.oid }],
    });
    console.log(`新 agentA_v2 撤单结果: ${JSON.stringify(cancelV2.response.data.statuses)}`);
  }

  console.log("\n=== Step 9: 将测试资金全部转回主测试地址并最终核对 ===");
  const reclaimToMaster = async (
    label: string,
    targetWallet: typeof builderWallet,
    targetExchange: ExchangeClient,
  ) => {
    const [perp, spot, targetAbs] = await Promise.all([
      getPerpSummary(info, targetWallet.address),
      getSpotUsdcBalance(info, targetWallet.address),
      info.userAbstraction({ user: targetWallet.address }),
    ]);
    const destDex =
      masterAbstraction === "unifiedAccount" || masterAbstraction === "portfolioMargin"
        ? "spot"
        : "";

    if (targetAbs === "unifiedAccount" || targetAbs === "portfolioMargin") {
      if (spot > 0.01) {
        const amt = Math.floor(spot * 1e6) / 1e6;
        console.log(`${label}(unified) sendAsset 转回主账户 ${amt} USDC...`);
        await targetExchange.sendAsset({
          destination: masterAccount.address,
          sourceDex: "spot",
          destinationDex: destDex,
          token: usdcSpotTokenId,
          amount: String(amt),
        });
        await sleep(800);
      }
      return;
    }

    if (perp.withdrawable > 0.01) {
      const amountToMaster = Math.floor(perp.withdrawable * 1e6) / 1e6;
      console.log(`${label} sendAsset 从 Perp 转回主账户 ${amountToMaster} USDC...`);
      await targetExchange.sendAsset({
        destination: masterAccount.address,
        sourceDex: "",
        destinationDex: destDex,
        token: usdcSpotTokenId,
        amount: String(amountToMaster),
      });
      await sleep(800);
    }
    const spotLeft = await getSpotUsdcBalance(info, targetWallet.address);
    if (spotLeft > 0.01) {
      const amt = Math.floor(spotLeft * 1e6) / 1e6;
      console.log(`${label} spotSend 转回主账户 ${amt} USDC...`);
      await targetExchange.spotSend({
        destination: masterAccount.address,
        token: usdcSpotTokenId,
        amount: String(amt),
      });
      await sleep(800);
    }
  };

  await reclaimToMaster("Builder", builderWallet, builderExchange);
  await reclaimToMaster("AccountA", walletA, exchangeA);
  await reclaimToMaster("AccountB", walletB, exchangeB);

  const [masterSpotAfter, masterPerpAfter, builderFinalPerp, aFinalPerp, bFinalPerp] =
    await Promise.all([
      getSpotUsdcBalance(info, masterAccount.address),
      getPerpSummary(info, masterAccount.address),
      getPerpSummary(info, builderWallet.address),
      getPerpSummary(info, walletA.address),
      getPerpSummary(info, walletB.address),
    ]);

  console.log(
    `主账户最终余额 -> Spot USDC: ${masterSpotAfter.toFixed(6)} (初始 ${masterSpotBefore.toFixed(6)}, 净差 ${(masterSpotAfter - masterSpotBefore).toFixed(6)}), Perp: ${masterPerpAfter.accountValue.toFixed(6)}`,
  );
  console.log(
    `各测试账户最终 Perp 残余 -> Builder: ${builderFinalPerp.accountValue.toFixed(6)}, A: ${aFinalPerp.accountValue.toFixed(6)}, B: ${bFinalPerp.accountValue.toFixed(6)}`,
  );

  const report = {
    executedAt: new Date().toISOString(),
    network: "hyperliquid-testnet",
    masterAddress: maskAddress(masterAccount.address),
    masterAbstraction,
    asset: {
      coin: TARGET_COIN,
      assetIndex,
      szDecimals: assetMeta.szDecimals,
      btcAssetIndex: btcIndex,
    },
    accounts: {
      builder: maskAddress(builderWallet.address),
      copyA: maskAddress(walletA.address),
      copyB: maskAddress(walletB.address),
    },
    openOrdersResult: {
      copyA: getOrderStatusSummary(openResA.response.data.statuses),
      copyB: getOrderStatusSummary(openResB.response.data.statuses),
    },
    positionsBeforeClose: {
      copyA: posA.szi,
      copyB: posB.szi,
    },
    stopLossOrder: {
      oid: slOrder.oid,
      triggerPx: slTriggerPx,
      cancelStatus: cancelSlRes.response.data.statuses,
      remainingOpenOrders: openOrdersAfterCancel.length,
    },
    builderFeeVerification: {
      configuredTenthsBps: BUILDER_FEE_TENTHS_BPS,
      billedNotionalUsdc: Number(builderOrderNotionalSum.toFixed(6)),
      userFillsBuilderFeeSumUsdc: Number(builderFeeFieldSum.toFixed(8)),
      effectiveRatePercent: Number((effectiveRate * 100).toFixed(6)),
      builderPerpAccountDeltaUsdc: Number(builderPerpDelta.toFixed(8)),
      builderReferralRewardsDeltaUsdc: Number(builderRewardsDelta.toFixed(8)),
      builderUnclaimedRewardsDeltaUsdc: Number(unclaimedDelta.toFixed(8)),
    },
    agentRotation: {
      oldAgentAddress: maskAddress(agentAWallet.address),
      newAgentAddress: maskAddress(agentAv2Wallet.address),
      oldAgentRejected,
      oldAgentRejectionMsg,
      newAgentOrderVerified: true,
    },
    finalBalances: {
      masterSpotUsdc: masterSpotAfter,
      masterPerpUsdc: masterPerpAfter.accountValue,
      builderPerpUsdc: builderFinalPerp.accountValue,
      copyAPerpUsdc: aFinalPerp.accountValue,
      copyBPerpUsdc: bFinalPerp.accountValue,
    },
  };
  const reportPath = path.resolve(process.cwd(), "results.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`脱敏实测报告已写入: ${reportPath}`);
}

main().catch((err) => {
  console.error("Spike 2 验证脚本执行失败:", formatError(err));
  process.exit(1);
});
