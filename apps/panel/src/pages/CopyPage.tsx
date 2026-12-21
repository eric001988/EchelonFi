import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AccountSummaryResponse,
  CopyMode,
  RiskPreference,
  SubscriptionDto,
  WhaleDto,
} from '@echelonfi/contracts';
import { ServiceApiError } from '../api/client';
import {
  accountApi,
  engineApi,
  fetchHlAccountStates,
  getHlTotalUsdc,
  ingestApi,
  radarApi,
  type HlAccountStateView,
} from '../api/services';
import {
  CopyBacktestBoard,
  type CopyBacktestStrategyParams,
  type CopyBacktestVerdict,
} from '../components/CopyBacktestBoard';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import {
  formatNumber,
  formatPct,
  formatRiskProfileLabel,
  formatTime,
  formatWhaleMetricsBrief,
  isAnomalyOrEliminatedKoi,
  pnlClassName,
  shortenAddress,
  sortKoiByQuality,
} from '../utils/format';
import {
  depositUsdcViaHyperliquidWallet,
  getTransferableUsdc,
  waitForFundingBalance,
} from '../utils/hl-deposit';

export function CopyPage() {
  const {
    network,
    accessToken,
    user,
    walletMode,
    testEoaPrivateKey,
    setActiveTab,
    portfolio,
    refreshPortfolio,
    selectedWhalesForCopy,
    setSelectedWhalesForCopy,
    autoBacktestOnCopyOpen,
    setAutoBacktestOnCopyOpen,
  } = useSession();

  const [accountSummary, setAccountSummary] = useState<AccountSummaryResponse | null>(null);
  const [subscriptions, setSubscriptions] = useState<SubscriptionDto[]>([]);
  const [whales, setWhales] = useState<WhaleDto[]>([]);
  const [hlStates, setHlStates] = useState<Record<string, HlAccountStateView>>({});

  // 多锦鲤组合一键智能跟单参数
  const [selectedKoi, setSelectedKoi] = useState<string[]>([]);
  const [manualKoiInput, setManualKoiInput] = useState('');
  const [allocateUsdc, setAllocateUsdc] = useState('25');
  const [copyMode, setCopyMode] = useState<CopyMode>('fixed_amount');
  const [fixedMarginUsdc, setFixedMarginUsdc] = useState('20');
  const [proportionalRatio, setProportionalRatio] = useState('1');
  const [maxLeverage, setMaxLeverage] = useState('5');
  const [stopLossPct, setStopLossPct] = useState('8');
  const [takeProfitPct, setTakeProfitPct] = useState('');
  const [dailyMaxLossPct, setDailyMaxLossPct] = useState('10');
  const [riskPreference, setRiskPreference] = useState<RiskPreference>('balanced');
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [backtestVerdict, setBacktestVerdict] = useState<CopyBacktestVerdict | null>(null);
  const [allowEarlyReduce, setAllowEarlyReduce] = useState(false);

  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needFundingJump, setNeedFundingJump] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (selectedWhalesForCopy.length > 0) {
      const normalized = Array.from(
        new Set(selectedWhalesForCopy.map((a) => a.trim().toLowerCase()).filter(Boolean)),
      ).slice(0, 8);
      if (normalized.length > 0) {
        setSelectedKoi(normalized);
      }
      setSelectedWhalesForCopy([]);
      if (autoBacktestOnCopyOpen) {
        setAutoBacktestOnCopyOpen(false);
        // 仅滚动定位至回测看板，不再自动触发回测，由用户主动点击按钮开始
        setTimeout(() => {
          document.getElementById('copy-backtest-board')?.scrollIntoView({ behavior: 'smooth' });
        }, 120);
      }
    }
  }, [
    selectedWhalesForCopy,
    setSelectedWhalesForCopy,
    autoBacktestOnCopyOpen,
    setAutoBacktestOnCopyOpen,
  ]);

  const loadAll = useCallback(
    async (options?: { preserveError?: boolean }) => {
      setLoading(true);
      if (!options?.preserveError) {
        setError(null);
        setNeedFundingJump(false);
      }
      try {
        const [subs, whaleListRes, accRes] = await Promise.all([
          engineApi.listSubscriptions(user?.id, network),
          // 含休眠账号一并拉取：选择器只列活跃锦鲤，休眠信息用于提示已选锦鲤变为休眠
          radarApi
            .listWhales({ limit: 300, offset: 0, includeInactive: true })
            .catch(() => ({ items: [], total: 0 })),
          accessToken
            ? accountApi.getSummary(accessToken, network).catch(() => null)
            : Promise.resolve(null),
        ]);

        setSubscriptions(subs);
        setWhales(whaleListRes.items);
        setAccountSummary(accRes);

        if (whaleListRes.items.length > 0) {
          const sorted = sortKoiByQuality(
            whaleListRes.items.filter((k) => k.isActive !== false && !isAnomalyOrEliminatedKoi(k)),
          );
          const withSamples = sorted.filter((w) => (w.closedTradeCount ?? 0) > 0);
          const defaults = (withSamples.length > 0 ? withSamples : sorted)
            .slice(0, 2)
            .map((w) => w.address.toLowerCase());
          setSelectedKoi((prev) => (prev.length > 0 ? prev : defaults));
        }

        const addrs = new Set<string>();
        if (accRes?.fundingAccount) addrs.add(accRes.fundingAccount.address);
        for (const acc of accRes?.copyAccounts ?? []) addrs.add(acc.address);
        for (const sub of subs) addrs.add(sub.copyAccountAddress);
        if (addrs.size > 0) {
          const states = await fetchHlAccountStates(network, Array.from(addrs));
          setHlStates(states);
        }
        void refreshPortfolio();
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载跟单订阅与仓位失败');
      } finally {
        setLoading(false);
      }
    },
    [accessToken, network, user?.id, refreshPortfolio],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !accessToken) {
      setNeedFundingJump(false);
      setError('请先登录后再开始跟单');
      return;
    }
    const cleanKoiList = Array.from(
      new Set(selectedKoi.map((addr) => addr.trim().toLowerCase()).filter(Boolean)),
    );
    if (cleanKoiList.length === 0) {
      setNeedFundingJump(false);
      setError('请至少选择 1 位锦鲤组成跟单组合');
      return;
    }
    if (cleanKoiList.length > 8) {
      setNeedFundingJump(false);
      setError('单次智能跟单组合最多支持选择 8 位锦鲤');
      return;
    }
    const invalidAddr = cleanKoiList.find((addr) => !/^0x[a-f0-9]{40}$/.test(addr));
    if (invalidAddr) {
      setNeedFundingJump(false);
      setError(`存在无效的锦鲤 EVM 地址：${invalidAddr}`);
      return;
    }
    const allocNum = Number(allocateUsdc.trim());
    if (!Number.isFinite(allocNum) || allocNum < 10) {
      setNeedFundingJump(false);
      setError('投入跟单资金须不低于 10 USDC（满足 Hyperliquid 最小下单门槛）');
      return;
    }

    setBusyKey('create-sub');
    setBusyStage('正在校验资金账户与链上余额...');
    setError(null);
    setNeedFundingJump(false);
    setNotice(null);
    try {
      const occupiedIds = subscriptions
        .filter((s) => s.status !== 'stopped')
        .map((s) => s.copyAccountId);
      void occupiedIds;

      // 阶段 A：获取最新账户摘要，未开通资金账户则自动静默开户
      let latestSummary = await accountApi.getSummary(accessToken, network);
      let fundingAcc = latestSummary.fundingAccount;
      let autoProvisioned = false;
      if (!fundingAcc) {
        setBusyStage('正在自动开通 Privy 资金账户...');
        const provisioned = await accountApi.provisionFundingAccount(accessToken, { network });
        fundingAcc = provisioned.fundingAccount;
        autoProvisioned = provisioned.created;
        latestSummary = {
          ...latestSummary,
          fundingAccount: fundingAcc,
        };
        setAccountSummary(latestSummary);
      }

      // 阶段 B：实时查询链上余额，资金账户不足且主钱包足够时自动调起 0 gas EIP-712 sendAsset 充值
      // 【默认主资金账户直连跟单】：不再每次预先新建子账户或内部划转，仅在同币种持仓冲突时按需隔离
      const freshStates = await fetchHlAccountStates(network, [user.loginAddress, fundingAcc.address]);
      setHlStates((prev) => ({ ...prev, ...freshStates }));

      const loginState = freshStates[user.loginAddress.toLowerCase()];
      const fundingState = freshStates[fundingAcc.address.toLowerCase()];
      const fundingTransferable = getTransferableUsdc(fundingState);
      const deficit = Math.max(0, allocNum - fundingTransferable);

      let depositedUsdc: string | null = null;
      if (deficit > 0.01) {
        const isNewFunding = getHlTotalUsdc(fundingState) <= 0.0001;
        const needDeposit = isNewFunding
          ? Math.ceil((deficit + 1) * 100) / 100
          : Math.ceil(deficit * 100) / 100;
        const loginTotal = getHlTotalUsdc(loginState);

        if (loginTotal < needDeposit) {
          setNeedFundingJump(true);
          throw new Error(
            `余额不足：资金账户可用 ${fundingTransferable.toFixed(2)} USDC，主钱包 HL 可用 ${loginTotal.toFixed(2)} USDC，本次需向资金账户充值 ${needDeposit.toFixed(2)} USDC${isNewFunding ? '（含 1 USDC 首次激活费）' : ''}。请先向主钱包或充值地址 ${fundingAcc.address} 充入 USDC。`,
          );
        }

        setBusyStage(
          `请在钱包中确认充值 ${needDeposit.toFixed(2)} USDC（0 gas${isNewFunding ? '，含 1 USDC 激活费' : ''}）...`,
        );
        await depositUsdcViaHyperliquidWallet({
          network,
          walletMode,
          fromAddress: user.loginAddress,
          testEoaPrivateKey,
          destinationAddress: fundingAcc.address,
          amountUsdc: needDeposit.toFixed(2),
        });
        depositedUsdc = needDeposit.toFixed(2);

        setBusyStage('充值已提交，正在等待 Hyperliquid 确认到账...');
        const confirmed = await waitForFundingBalance({
          network,
          address: fundingAcc.address,
          minTransferableUsdc: allocNum,
          timeoutMs: 12_000,
        });
        if (confirmed) {
          setHlStates((prev) => ({
            ...prev,
            [fundingAcc!.address.toLowerCase()]: confirmed,
          }));
        }
        if (getTransferableUsdc(confirmed) < allocNum - 0.01) {
          throw new Error(
            `充值 ${depositedUsdc} USDC 已提交，但 12 秒内暂未查询到足够到账余额。请稍等数秒后再次点击「一键开启智能跟单」，系统将直接复用已到账资金，不会重复扣款。`,
          );
        }
      }

      // 阶段 C：直接在主资金账户静默签发/复用 30 天无提币 API 代理与 0.05% Builder Fee（0 子账户、0 划转）
      setBusyStage('正在为主资金账户静默完成无提币下单授权（零子账户、零划转）...');
      const prepared = await accountApi.prepareFundingTrading(accessToken, {
        network,
        minBalanceUsdc: '10',
      });
      const tradingAccount = prepared.fundingAccount;

      const activeOnAccount = new Set(
        subscriptions
          .filter(
            (s) =>
              s.status !== 'stopped' &&
              s.copyAccountAddress.toLowerCase() === tradingAccount.address.toLowerCase(),
          )
          .map((s) => s.whaleAddress.toLowerCase()),
      );

      setBusyStage(`正在为 ${cleanKoiList.length} 位锦鲤激活智能跟单订阅...`);
      const createdList: SubscriptionDto[] = [];
      let skippedCount = 0;
      for (const koiAddr of cleanKoiList) {
        if (activeOnAccount.has(koiAddr)) {
          skippedCount += 1;
          continue;
        }
        const created = await engineApi.createSubscription({
          userId: user.id,
          copyAccountId: tradingAccount.id,
          copyAccountAddress: tradingAccount.address,
          whaleAddress: koiAddr as `0x${string}`,
          network,
          copyMode,
          fixedMarginUsdc: fixedMarginUsdc.trim(),
          proportionalRatio: Number(proportionalRatio) || 1,
          maxLeverage: Math.min(50, Math.max(1, Math.round(Number(maxLeverage) || 5))),
          maxSingleMarginRatio: 0.2,
          stopLossPct: Math.min(0.9, Math.max(0.005, (Number(stopLossPct) || 8) / 100)),
          takeProfitPct: takeProfitPct.trim() ? Number(takeProfitPct) / 100 : null,
          dailyMaxLossPct: Math.min(1, Math.max(0.01, (Number(dailyMaxLossPct) || 10) / 100)),
          riskPreference,
          decisionEnabled,
          allowEarlyReduce,
        });
        createdList.push(created);
      }

      // 容错自动同步所有活跃订阅锦鲤到 ingest-service WS 监听
      const allActiveKoi = Array.from(
        new Set([
          ...subscriptions
            .filter((s) => s.status !== 'stopped')
            .map((s) => s.whaleAddress.toLowerCase()),
          ...createdList.map((s) => s.whaleAddress.toLowerCase()),
        ]),
      ) as `0x${string}`[];
      let wsSyncNote = '';
      if (allActiveKoi.length > 0) {
        try {
          await ingestApi.syncSubscriptions({ whales: allActiveKoi });
          wsSyncNote = `，已同步 ${allActiveKoi.length} 位锦鲤至实时监听`;
        } catch {
          wsSyncNote = '（提示：实时行情监听同步失败，可稍后检查 ingest-service）';
        }
      }

      const steps: string[] = [];
      if (autoProvisioned || prepared.createdFunding) steps.push('已自动开通资金账户');
      if (depositedUsdc) steps.push(`已从主钱包 0 gas 充值 ${depositedUsdc} USDC`);
      steps.push(
        `直连主资金账户 ${shortenAddress(tradingAccount.address)}（零新建子账户、零划转；同币种冲突时将自动按需隔离）`,
      );
      steps.push(
        `完成无提币下单授权，新增 ${createdList.length} 位锦鲤订阅${skippedCount > 0 ? `（跳过 ${skippedCount} 位已活跃锦鲤）` : ''}${wsSyncNote}`,
      );
      setNotice(`智能跟单已开启！${steps.join('，')}。`);
      await loadAll({ preserveError: true });
    } catch (err) {
      if (err instanceof ServiceApiError && err.status === 404) {
        setNeedFundingJump(false);
        setError(
          '后端 account-service 尚未加载最新静默编排接口（HTTP 404），请在运行 yarn dev:all 的终端按 Ctrl+C 并重新执行 yarn dev:all 后重试。',
        );
      } else {
        const msg = err instanceof Error ? err.message : '开启跟单失败';
        setNeedFundingJump(
          msg.includes('余额不足') && msg.includes('充值地址'),
        );
        setError(msg);
      }
      void refreshPortfolio();
    } finally {
      setBusyKey(null);
      setBusyStage(null);
    }
  };

  const handleTogglePause = async (sub: SubscriptionDto) => {
    const nextStatus = sub.status === 'active' ? 'paused' : 'active';
    setBusyKey(`toggle-${sub.id}`);
    setError(null);
    setNotice(null);
    try {
      await engineApi.updateSubscription(sub.id, { status: nextStatus });
      setNotice(`订阅 ${shortenAddress(sub.id)} 状态已切换为 ${nextStatus}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新订阅状态失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleStopAndFlatten = async (sub: SubscriptionDto) => {
    const otherActiveOnSameAccount = subscriptions.filter(
      (s) => s.id !== sub.id && s.copyAccountId === sub.copyAccountId && s.status !== 'stopped',
    );
      const confirmMsg =
      otherActiveOnSameAccount.length > 0
        ? `确认停止订阅 ${shortenAddress(sub.id)}？该账户仍有 ${otherActiveOnSameAccount.length} 个未停止锦鲤订阅，本次将仅平掉本订阅认领仓位，不影响其他锦鲤仓位。`
        : `确认立即停止订阅 ${shortenAddress(sub.id)}？系统将市价平仓、撤止损；若绑定的是按需隔离子账户将自动把余额划回主资金账户。`;
    if (!window.confirm(confirmMsg)) {
      return;
    }
    setBusyKey(`stop-${sub.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await engineApi.stopSubscription(sub.id);
      const isFundingAccountSub =
        accountSummary?.fundingAccount?.id === sub.copyAccountId ||
        accountSummary?.fundingAccount?.address.toLowerCase() ===
          sub.copyAccountAddress.toLowerCase();
      let reclaimMsg = '';
      if (isFundingAccountSub) {
        reclaimMsg = '，资金保留在主资金账户中（无需划回）';
      } else if (otherActiveOnSameAccount.length > 0) {
        reclaimMsg = `，同子账户尚有 ${otherActiveOnSameAccount.length} 个未停止锦鲤订阅，资金保留在共享子账户中`;
      } else if (accessToken) {
        try {
          const reclaimed = await accountApi.reclaimCopyAccount(accessToken, sub.copyAccountId);
          reclaimMsg =
            Number(reclaimed.reclaimedAmountUsdc) > 0
              ? `，已自动划回 ${reclaimed.reclaimedAmountUsdc} USDC 至资金账户`
              : '，子账户无剩余可划回资金';
        } catch (reclaimErr) {
          reclaimMsg = `（自动资金回收失败：${reclaimErr instanceof Error ? reclaimErr.message : '请稍后重试'}）`;
        }
      }
      const remainingActiveKoi = Array.from(
        new Set(
          subscriptions
            .filter((s) => s.id !== sub.id && s.status !== 'stopped')
            .map((s) => s.whaleAddress.toLowerCase()),
        ),
      ) as `0x${string}`[];
      try {
        await ingestApi.syncSubscriptions({ whales: remainingActiveKoi });
      } catch {
        // 监听同步失败不阻断停止流程
      }
      setNotice(
        `已停止订阅 ${shortenAddress(sub.id)}（平仓订单: ${res.closedOrders ?? 0}，撤销挂单: ${res.canceledOrders ?? 0}${reclaimMsg}）`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '一键停止平仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  // 聚合所有跟单账户的实时持仓
  const flatPositions = Object.values(hlStates).flatMap((state) =>
    state.positions.map((pos) => ({
      accountAddress: state.address,
      ...pos,
    })),
  );
  const totalUnrealizedPnl = flatPositions.reduce((sum, p) => sum + Number(p.unrealizedPnl || 0), 0);
  const totalPositionValue = flatPositions.reduce((sum, p) => sum + Math.abs(Number(p.positionValue || 0)), 0);

  // 实时预览是否会在一键跟单时自动调起钱包 0 gas 充值
  const previewSummary = portfolio.summary ?? accountSummary;
  const previewFundingAddr = previewSummary?.fundingAccount?.address?.toLowerCase();
  const previewFundingState =
    portfolio.fundingHl ?? (previewFundingAddr ? hlStates[previewFundingAddr] : undefined);
  const previewFunding = getTransferableUsdc(previewFundingState);
  const previewFundingIsNew = getHlTotalUsdc(previewFundingState) <= 0.0001;
  const previewLogin = getHlTotalUsdc(portfolio.loginHl);
  const previewAlloc = Number(allocateUsdc.trim());
  const previewDeficit =
    Number.isFinite(previewAlloc) && previewAlloc >= 10
      ? Math.max(0, previewAlloc - previewFunding)
      : 0;
  const previewNeedDeposit =
    previewDeficit > 0.01
      ? previewFundingIsNew
        ? Math.ceil((previewDeficit + 1) * 100) / 100
        : Math.ceil(previewDeficit * 100) / 100
      : 0;
  const willAutoDeposit = previewNeedDeposit > 0 && previewLogin >= previewNeedDeposit;
  const copyAccounts = previewSummary?.copyAccounts ?? [];
  const totalCopyEquityUsdc = copyAccounts.reduce((sum, acc) => {
    const state =
      hlStates[acc.address.toLowerCase()] ?? portfolio.hlStates[acc.address.toLowerCase()];
    return sum + getHlTotalUsdc(state);
  }, 0);
  const totalCopyAvailableUsdc = copyAccounts.reduce((sum, acc) => {
    const state =
      hlStates[acc.address.toLowerCase()] ?? portfolio.hlStates[acc.address.toLowerCase()];
    return sum + getTransferableUsdc(state);
  }, 0);
  const totalMarginUsedUsdc = copyAccounts.reduce((sum, acc) => {
    const state =
      hlStates[acc.address.toLowerCase()] ?? portfolio.hlStates[acc.address.toLowerCase()];
    const used = Number(state?.totalMarginUsed ?? 0);
    return sum + (Number.isFinite(used) ? used : 0);
  }, 0);

  const sortedKoi = useMemo(
    () =>
      sortKoiByQuality(
        whales.filter((k) => k.isActive !== false && !isAnomalyOrEliminatedKoi(k)),
      ),
    [whales],
  );
  const quickKoi = useMemo(() => sortedKoi.slice(0, 8), [sortedKoi]);
  const koiMetaMap = useMemo(() => {
    const map = new Map<string, WhaleDto>();
    for (const k of whales) map.set(k.address.toLowerCase(), k);
    return map;
  }, [whales]);
  const dormantSelectedKoi = selectedKoi
    .map((a) => koiMetaMap.get(a.toLowerCase()))
    .filter((k): k is WhaleDto => k?.isActive === false);
  const activeKoiSet = useMemo(
    () =>
      new Set(
        subscriptions
          .filter((s) => s.status !== 'stopped')
          .map((s) => s.whaleAddress.toLowerCase()),
      ),
    [subscriptions],
  );
  const selectedKoiSet = useMemo(
    () => new Set(selectedKoi.map((a) => a.toLowerCase())),
    [selectedKoi],
  );
  const toggleKoi = (address: string) => {
    const lower = address.toLowerCase();
    setSelectedKoi((prev) => {
      if (prev.includes(lower)) {
        return prev.filter((a) => a !== lower);
      }
      if (prev.length >= 8) {
        setError('单次智能跟单组合最多支持选择 8 位锦鲤');
        return prev;
      }
      return [...prev, lower];
    });
  };
  const handleAddManualKoi = () => {
    const clean = manualKoiInput.trim().toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(clean)) {
      setError('请输入有效的 40 位十六进制锦鲤 EVM 地址');
      return;
    }
    if (selectedKoiSet.has(clean)) {
      setManualKoiInput('');
      return;
    }
    if (selectedKoi.length >= 8) {
      setError('单次智能跟单组合最多支持选择 8 位锦鲤');
      return;
    }
    setError(null);
    setSelectedKoi((prev) => [...prev, clean]);
    setManualKoiInput('');
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">跟单控制台 · 订阅与实时仓位</h1>
          <p className="page-desc">
            对接 copy-engine-service (4106)：多选多位锦鲤组成智能跟单组合，由快速决策模型实时分配跟哪个、跟多少，并支持一键停止平仓。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '刷新中...' : '刷新订阅与 HL 仓位'}
          </button>
        </div>
      </div>

      {!accessToken && (
        <div className="alert alert-warn">
          <span>当前未登录，仅可查看订阅与仓位；如需绑定您的跟单账户创建订阅，请先登录。</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setActiveTab('login')}>
            去登录
          </button>
        </div>
      )}

      {error && (
        <div className="alert alert-err" role="alert">
          <span>{error}</span>
          <div className="row-gap">
            {needFundingJump && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => setActiveTab('funding')}
              >
                前往资金页充值 →
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setError(null);
                setNeedFundingJump(false);
              }}
            >
              关闭
            </button>
          </div>
        </div>
      )}
      {notice && (
        <div className="alert alert-ok">
          <span>{notice}</span>
          <button type="button" className="btn btn-sm" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="grid-4">
        <div className="stat-card">
          <span className="stat-label">跟单账户剩余可用资金</span>
          <span
            className={`stat-value mono ${totalCopyAvailableUsdc > 0 ? 'text-pos' : ''}`}
          >
            {formatNumber(totalCopyAvailableUsdc, 2)} USDC
          </span>
          <span className="stat-meta">
            总权益 {formatNumber(totalCopyEquityUsdc, 2)} · 资金账户 {formatNumber(previewFunding, 2)} · 主钱包 {formatNumber(previewLogin, 2)} USDC
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">运行中订阅 / 子账户配额</span>
          <span className="stat-value text-pos">
            {subscriptions.filter((s) => s.status === 'active').length}
          </span>
          <span className="stat-meta">
            子账户 {copyAccounts.length} / 5 · 累计订阅 {subscriptions.length}
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">当前持仓总名义价值</span>
          <span className="stat-value">{formatNumber(totalPositionValue, 2)} USDC</span>
          <span className="stat-meta">
            活跃持仓: {flatPositions.length} · 已用保证金: {formatNumber(totalMarginUsedUsdc, 2)} USDC
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">实时未实现盈亏</span>
          <span className={`stat-value ${pnlClassName(totalUnrealizedPnl)}`}>
            {totalUnrealizedPnl > 0 ? '+' : ''}
            {formatNumber(totalUnrealizedPnl, 2)} USDC
          </span>
          <span className="stat-meta">来源: Hyperliquid {network}</span>
        </div>
      </div>

      {/* 极简一键跟单 */}
      <section className="card" id="quick-copy-card">
        <div className="card-header">
          <h2 className="card-title">一键开始跟单</h2>
          <StatusBadge tone="info">0.05% Builder Fee + 原生止损 · 静默托管</StatusBadge>
        </div>
        <form onSubmit={handleCreateSubscription} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: '12px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-input)',
            }}
          >
            <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <div className="row-gap" style={{ flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                  多锦鲤智能跟单组合（已选 {selectedKoi.length} / 8）
                </span>
                <span className="text-muted" style={{ fontSize: 11.5 }}>
                  {decisionEnabled
                    ? '无白名单限制，开仓/加仓由 gemini-decision-2 按你的限制条件动态分配跟哪个、跟多少'
                    : '无白名单限制，已弃用决策模型：盲跟所选锦鲤的全部开仓/加仓'}
                </span>
              </div>
              {selectedKoi.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setSelectedKoi([])}
                >
                  清空已选
                </button>
              )}
            </div>

            {selectedKoi.length > 0 ? (
              <div className="bt-coins-bar">
                {selectedKoi.map((addr) => {
                  const meta = koiMetaMap.get(addr.toLowerCase());
                  return (
                    <span
                      key={addr}
                      className="bt-coin-tab active"
                      style={{ cursor: 'default', gap: 6 }}
                    >
                      {meta && (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          [{meta.tier}]
                          {formatRiskProfileLabel(meta.riskProfile)
                            ? `·${formatRiskProfileLabel(meta.riskProfile)}`
                            : ''}
                        </span>
                      )}
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {shortenAddress(addr)}
                      </span>
                      {meta?.isActive === false && (
                        <span
                          title={meta.inactiveReason ?? '休眠账号'}
                          style={{
                            fontSize: 10,
                            padding: '1px 4px',
                            borderRadius: 4,
                            background: 'rgba(245, 158, 11, 0.2)',
                            color: '#fbbf24',
                          }}
                        >
                          休眠
                        </span>
                      )}
                      {meta && (
                        <span className="mono text-muted" style={{ fontSize: 11 }}>
                          {formatWhaleMetricsBrief(meta)}
                        </span>
                      )}
                      <button
                        type="button"
                        aria-label={`移除锦鲤 ${shortenAddress(addr)}`}
                        onClick={() => toggleKoi(addr)}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--text-secondary)',
                          cursor: 'pointer',
                          padding: '0 2px',
                          fontSize: 14,
                          lineHeight: 1,
                        }}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : (
              <div className="text-muted" style={{ fontSize: 12 }}>
                请点击下方锦鲤药丸、下拉选择或手动输入地址添加锦鲤（至少 1 位，最多 8 位）。
              </div>
            )}

            {dormantSelectedKoi.length > 0 && (
              <div className="alert alert-warn" role="alert">
                <span>
                  已选锦鲤中有 {dormantSelectedKoi.length} 位已变为休眠账号（
                  {dormantSelectedKoi
                    .map((k) => `${shortenAddress(k.address)}：${k.inactiveReason ?? '长期未交易'}`)
                    .join('；')}
                  ），长期不下单的账号不再算锦鲤，建议移出组合。
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const dormant = new Set(dormantSelectedKoi.map((k) => k.address.toLowerCase()));
                    setSelectedKoi((prev) => prev.filter((a) => !dormant.has(a.toLowerCase())));
                  }}
                >
                  移出休眠锦鲤
                </button>
              </div>
            )}

            {quickKoi.length > 0 && (
              <div className="bt-coins-bar">
                {quickKoi.map((k) => {
                  const lower = k.address.toLowerCase();
                  const isSelected = selectedKoiSet.has(lower);
                  const isCopying = activeKoiSet.has(lower);
                  return (
                    <button
                      key={k.address}
                      type="button"
                      className={`bt-coin-tab ${isSelected ? 'active' : ''}`}
                      onClick={() => toggleKoi(k.address)}
                    >
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {isSelected ? '✓ ' : '+ '}[{k.tier}]
                      </span>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {shortenAddress(k.address)}
                      </span>
                      <span
                        className="mono"
                        style={{
                          fontSize: 11,
                          color:
                            k.profitFactor !== null &&
                            k.profitFactor !== undefined &&
                            k.profitFactor >= 1.5
                              ? '#34d399'
                              : k.profitFactor !== null &&
                                  k.profitFactor !== undefined &&
                                  k.profitFactor < 1
                                ? '#f87171'
                                : 'var(--text-muted)',
                        }}
                      >
                        {formatWhaleMetricsBrief(k)}
                      </span>
                      {isCopying && (
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 4px',
                            borderRadius: 4,
                            background: 'rgba(16, 185, 129, 0.2)',
                            color: '#34d399',
                          }}
                        >
                          跟单中
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="sub-koi-select">
                  + 从锦鲤池添加
                </label>
                <select
                  id="sub-koi-select"
                  className="select"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) toggleKoi(e.target.value);
                  }}
                >
                  <option value="">-- 选择锦鲤加入组合 --</option>
                  {sortedKoi.map((k) => {
                    const checked = selectedKoiSet.has(k.address.toLowerCase());
                    return (
                      <option key={k.address} value={k.address} disabled={checked}>
                        {checked ? '✓ ' : ''}[{k.tier}] {shortenAddress(k.address)} (
                        {formatWhaleMetricsBrief(k)})
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="sub-koi-manual">
                  手动添加锦鲤地址 (EVM)
                </label>
                <div className="row-gap">
                  <input
                    id="sub-koi-manual"
                    className="input mono"
                    value={manualKoiInput}
                    onChange={(e) => setManualKoiInput(e.target.value)}
                    placeholder="0x..."
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddManualKoi();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    style={{ whiteSpace: 'nowrap' }}
                    onClick={handleAddManualKoi}
                  >
                    + 添加
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="form-grid">

            <div className="field">
              <label className="field-label" htmlFor="sub-allocate">
                投入跟单资金 (USDC)
              </label>
              <input
                id="sub-allocate"
                className="input mono"
                value={allocateUsdc}
                onChange={(e) => setAllocateUsdc(e.target.value)}
                placeholder="25"
                required
              />
              <span className="text-muted" style={{ fontSize: 11 }}>
                默认直连主资金账户（可用 {formatNumber(previewFunding, 2)} USDC），零子账户、零划转费、零额外 1U 激活费；仅同币种冲突时按需隔离
              </span>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-margin">
                {copyMode === 'proportional' ? '兜底保证金 (USDC)' : '单笔开仓保证金 (USDC)'}
              </label>
              <input
                id="sub-margin"
                className="input mono"
                value={fixedMarginUsdc}
                onChange={(e) => setFixedMarginUsdc(e.target.value)}
                required
              />
              {copyMode === 'proportional' && (
                <span className="text-muted" style={{ fontSize: 11 }}>
                  正常按权益比例计算，仅获取权益失败时兜底
                </span>
              )}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-lev">
                最大杠杆倍数 (1–50x)
              </label>
              <input
                id="sub-lev"
                type="number"
                min={1}
                max={50}
                className="input mono"
                value={maxLeverage}
                onChange={(e) => setMaxLeverage(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-sl">
                自动触发止损 (%)
              </label>
              <input
                id="sub-sl"
                type="number"
                step="0.5"
                min={0.5}
                max={90}
                className="input mono"
                value={stopLossPct}
                onChange={(e) => setStopLossPct(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-risk">
                决策风险偏好
              </label>
              <select
                id="sub-risk"
                className="select"
                value={riskPreference}
                onChange={(e) => setRiskPreference(e.target.value as RiskPreference)}
              >
                <option value="conservative">保守 (conservative)</option>
                <option value="balanced">均衡 (balanced)</option>
                <option value="aggressive">激进 (aggressive)</option>
              </select>
            </div>
          </div>

          {/* 是否弃用快速决策模型（回测看板「弃用决策模型」按钮可一键关闭此开关） */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              border: `1px solid ${decisionEnabled ? 'rgba(56, 189, 248, 0.4)' : 'rgba(245, 158, 11, 0.45)'}`,
              background: decisionEnabled ? 'rgba(56, 189, 248, 0.06)' : 'rgba(245, 158, 11, 0.06)',
            }}
          >
            <label
              className="checkbox-row"
              style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-primary)' }}
            >
              <input
                id="sub-decision-enabled"
                type="checkbox"
                checked={decisionEnabled}
                onChange={(e) => setDecisionEnabled(e.target.checked)}
              />
              使用快速决策模型（关闭 = 盲跟，完全照搬锦鲤开仓）
            </label>
            <span className="text-muted" style={{ fontSize: 11.5 }}>
              {decisionEnabled
                ? '开仓/加仓由 gemini-decision-2 结合你设置的风险偏好、杠杆、保证金、止损与熔断裁决跟不跟、跟多少；减仓/平仓永久豁免直通。'
                : '已弃用决策模型：锦鲤的每笔开仓/加仓都不经模型裁决，按你的仓位参数原样跟随。'}
            </span>
            {backtestVerdict ? (
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                最近一次回测（{backtestVerdict.rangeLabel}）：盲跟{' '}
                <strong className={`mono ${pnlClassName(backtestVerdict.blindReturnPct)}`}>
                  {backtestVerdict.blindReturnPct >= 0 ? '+' : ''}
                  {backtestVerdict.blindReturnPct.toFixed(2)}%
                </strong>
                {backtestVerdict.modelReturnPct !== null && backtestVerdict.returnDiffPct !== null ? (
                  <>
                    {' · 带模型 '}
                    <strong className={`mono ${pnlClassName(backtestVerdict.modelReturnPct)}`}>
                      {backtestVerdict.modelReturnPct >= 0 ? '+' : ''}
                      {backtestVerdict.modelReturnPct.toFixed(2)}%
                    </strong>
                    {' → '}
                    {backtestVerdict.returnDiffPct > 0
                      ? `模型多赚 ${backtestVerdict.returnDiffPct.toFixed(2)} 个百分点，建议保留决策模型`
                      : `模型未跑赢盲跟（${backtestVerdict.returnDiffPct.toFixed(2)} 个百分点），可考虑弃用决策模型`}
                  </>
                ) : (
                  '（该次未启用决策模型，勾选后重新回测可对比）'
                )}
              </span>
            ) : (
              <span className="text-muted" style={{ fontSize: 11.5 }}>
                拿不准要不要用？前往下方「历史回测看板」，对比盲跟与带模型的最终收益率后再决定是否弃用。
              </span>
            )}
          </div>

          <details style={{ padding: '8px 12px', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)' }}>
            <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 12 }}>
              高级风控设置（仓位模式、止盈、单日熔断、提前减仓）
            </summary>
            <div className="form-grid" style={{ marginTop: 10 }}>
              <div className="field">
                <label className="field-label" htmlFor="sub-mode">
                  仓位模式
                </label>
                <select
                  id="sub-mode"
                  className="select"
                  value={copyMode}
                  onChange={(e) => setCopyMode(e.target.value as CopyMode)}
                >
                  <option value="fixed_amount">固定保证金 (fixed_amount)</option>
                  <option value="proportional">按比例跟随 (proportional)</option>
                </select>
              </div>

              {copyMode === 'proportional' && (
                <div className="field">
                  <label className="field-label" htmlFor="sub-ratio">
                    按比例系数 (0.1 ~ 10)
                  </label>
                  <input
                    id="sub-ratio"
                    className="input mono"
                    value={proportionalRatio}
                    onChange={(e) => setProportionalRatio(e.target.value)}
                  />
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor="sub-tp">
                  止盈比例 (%，可留空)
                </label>
                <input
                  id="sub-tp"
                  type="number"
                  step="0.5"
                  className="input mono"
                  value={takeProfitPct}
                  onChange={(e) => setTakeProfitPct(e.target.value)}
                  placeholder="可选"
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="sub-daily-loss">
                  单日熔断回撤上限 (%)
                </label>
                <input
                  id="sub-daily-loss"
                  type="number"
                  step="1"
                  min={1}
                  max={100}
                  className="input mono"
                  value={dailyMaxLossPct}
                  onChange={(e) => setDailyMaxLossPct(e.target.value)}
                />
              </div>
            </div>
            <div className="row-gap" style={{ marginTop: 10 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowEarlyReduce}
                  onChange={(e) => setAllowEarlyReduce(e.target.checked)}
                />
                允许提前减仓退出
              </label>
            </div>
          </details>

          {error && (
            <div className="alert alert-err" role="alert">
              <span>{error}</span>
              {needFundingJump && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => setActiveTab('funding')}
                >
                  前往资金页充值 →
                </button>
              )}
            </div>
          )}

          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            {willAutoDeposit ? (
              <span style={{ fontSize: 12, color: 'var(--accent-blue, #60a5fa)' }}>
                当前主资金账户余额不足，点击「一键开启智能跟单」将自动调起您的钱包签一次 0 gas 充值（约{' '}
                <strong className="mono">{previewNeedDeposit.toFixed(2)} USDC</strong>
                {previewFundingIsNew ? '，含首次激活费 1 USDC' : ''}
                ），到账后直接在主资金账户内静默完成无提币授权（零新建子账户、零划转）并为 {selectedKoi.length} 位锦鲤开启智能跟单。
              </span>
            ) : (
              <span className="text-muted" style={{ fontSize: 12 }}>
                默认在<strong>主资金账户</strong>内统一跟单（零子账户、零划转费、零额外 1U 激活费）；仅当多位锦鲤同币种同时持仓冲突时，系统自动按需启用隔离子账户防抵消。
                {decisionEnabled
                  ? '开仓/加仓由 gemini-decision-2 裁决跟不跟、跟多少。'
                  : '开仓/加仓盲跟锦鲤（已弃用决策模型）。'}
              </span>
            )}
            <div className="row-gap" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  document.getElementById('copy-backtest-board')?.scrollIntoView({
                    behavior: 'smooth',
                  });
                }}
              >
                前往历史回测看板 ↓
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busyKey === 'create-sub' || !accessToken || selectedKoi.length === 0}
              >
                {busyKey === 'create-sub'
                  ? (busyStage ?? '正在处理...')
                  : `一键开启智能跟单 (${selectedKoi.length} 位锦鲤)`}
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* 多锦鲤组合历史回测 · 快速决策模型效果看板 */}
      <CopyBacktestBoard
        koiPool={whales}
        selectedKoi={selectedKoi}
        onSelectedKoiChange={setSelectedKoi}
        initialCapitalUsdc={allocateUsdc}
        copyMode={copyMode}
        fixedMarginUsdc={fixedMarginUsdc}
        proportionalRatio={proportionalRatio}
        maxLeverage={maxLeverage}
        stopLossPct={stopLossPct}
        takeProfitPct={takeProfitPct}
        dailyMaxLossPct={dailyMaxLossPct}
        riskPreference={riskPreference}
        liveDecisionEnabled={decisionEnabled}
        onAbandonDecisionModel={() => setDecisionEnabled(false)}
        onApplyStrategyToLive={(params: CopyBacktestStrategyParams) => {
          setCopyMode(params.copyMode);
          setFixedMarginUsdc(params.fixedMarginUsdc);
          setProportionalRatio(params.proportionalRatio);
          setMaxLeverage(params.maxLeverage);
          setStopLossPct(params.stopLossPct);
          setTakeProfitPct(params.takeProfitPct);
          setDailyMaxLossPct(params.dailyMaxLossPct);
          setRiskPreference(params.riskPreference);
          setDecisionEnabled(params.decisionEnabled);
          setNotice('已将回测策略与风控参数同步到上方实盘表单（未改动投入跟单资金）');
        }}
        onVerdictChange={setBacktestVerdict}
      />

      {/* 跟单订阅列表 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">跟单订阅列表</h2>
          <span className="card-subtitle">共 {subscriptions.length} 个订阅</span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>订阅 ID</th>
                <th>跟单账户</th>
                <th>账户剩余 / 总权益</th>
                <th>跟踪锦鲤</th>
                <th>状态</th>
                <th>模式 / 金额 / 杠杆</th>
                <th>止损 / 止盈 / 熔断</th>
                <th>决策偏好</th>
                <th>更新时间</th>
                <th>控制操作</th>
              </tr>
            </thead>
            <tbody>
              {subscriptions.length === 0 ? (
                <tr>
                  <td colSpan={10} className="empty-box">
                    暂无跟单订阅记录
                  </td>
                </tr>
              ) : (
                subscriptions.map((sub) => {
                  const subHl =
                    hlStates[sub.copyAccountAddress.toLowerCase()] ??
                    portfolio.hlStates[sub.copyAccountAddress.toLowerCase()];
                  return (
                  <tr key={sub.id}>
                    <td className="mono">{shortenAddress(sub.id, 6, 4)}</td>
                    <td className="mono">
                      <div>{shortenAddress(sub.copyAccountAddress)}</div>
                      {sub.coinAccountRoutes && Object.keys(sub.coinAccountRoutes).length > 0 && (
                        <div style={{ marginTop: 3, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {Object.entries(sub.coinAccountRoutes).map(([c, r]) => (
                            <StatusBadge key={c} tone="warn">
                              冲突隔离 {c}: {shortenAddress(r.accountAddress, 4, 3)}
                            </StatusBadge>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="mono">
                      {formatNumber(getTransferableUsdc(subHl), 2)} / {formatNumber(getHlTotalUsdc(subHl), 2)} USDC
                    </td>
                    <td className="mono">{shortenAddress(sub.whaleAddress)}</td>
                    <td>
                      <StatusBadge tone={resolveTone(sub.status)}>{sub.status}</StatusBadge>
                    </td>
                    <td className="mono">
                      {sub.copyMode === 'fixed_amount'
                        ? `${sub.fixedMarginUsdc} USDC`
                        : `${sub.proportionalRatio}x`}{' '}
                      · {sub.maxLeverage}x
                    </td>
                    <td className="mono">
                      SL {formatPct(sub.stopLossPct)} /{' '}
                      {sub.takeProfitPct ? `TP ${formatPct(sub.takeProfitPct)}` : 'TP -'} / 日限{' '}
                      {formatPct(sub.dailyMaxLossPct)}
                    </td>
                    <td>
                      <StatusBadge tone={sub.decisionEnabled ? 'info' : 'muted'}>
                        {sub.riskPreference}
                      </StatusBadge>
                    </td>
                    <td className="mono">{formatTime(sub.updatedAt)}</td>
                    <td>
                      <div className="row-gap">
                        {(sub.status === 'active' || sub.status === 'paused') && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyKey === `toggle-${sub.id}`}
                            onClick={() => void handleTogglePause(sub)}
                          >
                            {sub.status === 'active' ? '暂停' : '恢复'}
                          </button>
                        )}
                        {sub.status !== 'stopped' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyKey === `stop-${sub.id}`}
                            onClick={() => void handleStopAndFlatten(sub)}
                          >
                            {busyKey === `stop-${sub.id}` ? '平仓中...' : '一键停止平仓'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 当前实时 HL 仓位 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">当前实时永续仓位（Hyperliquid {network.toUpperCase()}）</h2>
          <span className="card-subtitle">直接查询各个跟单子账户在交易所的实际持仓状态</span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>跟单账户</th>
                <th>币种</th>
                <th>方向</th>
                <th>持仓数量</th>
                <th>开仓均价</th>
                <th>仓位名义价值</th>
                <th>未实现盈亏</th>
                <th>强平参考价</th>
                <th>杠杆</th>
              </tr>
            </thead>
            <tbody>
              {flatPositions.length === 0 ? (
                <tr>
                  <td colSpan={9} className="empty-box">
                    当前各跟单账户在 {network} 无活跃永续持仓
                  </td>
                </tr>
              ) : (
                flatPositions.map((pos, idx) => {
                  const szNum = Number(pos.szi);
                  const isLong = szNum > 0;
                  return (
                    <tr key={`${pos.accountAddress}-${pos.coin}-${idx}`}>
                      <td className="mono">{shortenAddress(pos.accountAddress)}</td>
                      <td className="mono" style={{ fontWeight: 700 }}>
                        {pos.coin}
                      </td>
                      <td>
                        <StatusBadge tone={isLong ? 'ok' : 'err'}>
                          {isLong ? '多 LONG' : '空 SHORT'}
                        </StatusBadge>
                      </td>
                      <td className="mono">{pos.szi}</td>
                      <td className="mono">{formatNumber(pos.entryPx, 4)}</td>
                      <td className="mono">{formatNumber(pos.positionValue, 2)} USDC</td>
                      <td className={`mono ${pnlClassName(pos.unrealizedPnl)}`}>
                        {Number(pos.unrealizedPnl) > 0 ? '+' : ''}
                        {formatNumber(pos.unrealizedPnl, 2)} USDC
                      </td>
                      <td className="mono">{formatNumber(pos.liquidationPx, 4)}</td>
                      <td className="mono">
                        {pos.leverageValue ? `${pos.leverageValue}x (${pos.leverageType ?? 'cross'})` : '-'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
