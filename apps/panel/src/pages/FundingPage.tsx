import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AccountSummaryResponse, TransferDto } from '@echelonfi/contracts';
import {
  accountApi,
  fetchHlAccountStates,
  getHlTotalUsdc,
  type HlAccountStateView,
} from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import { copyToClipboard, formatNumber, formatTime, shortenAddress } from '../utils/format';
import {
  buildWithdrawConfirmMessage,
  signWithBrowserWallet,
  signWithTestEoa,
} from '../utils/wallet';
import {
  depositUsdcViaHyperliquidWallet,
  getTransferableUsdc,
  waitForFundingBalance,
} from '../utils/hl-deposit';

export function FundingPage() {
  const {
    network,
    accessToken,
    user,
    walletMode,
    testEoaPrivateKey,
    setActiveTab,
    refreshPortfolio,
  } = useSession();

  const [summary, setSummary] = useState<AccountSummaryResponse | null>(null);
  const [transfers, setTransfers] = useState<TransferDto[]>([]);
  const [hlStates, setHlStates] = useState<Record<string, HlAccountStateView>>({});
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [depositAmount, setDepositAmount] = useState('25');
  const [depositStage, setDepositStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 显式签名确认提现弹窗状态
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawAccountId, setWithdrawAccountId] = useState('');
  const [withdrawDest, setWithdrawDest] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('10');
  const [withdrawNonce, setWithdrawNonce] = useState<number>(() => Date.now());

  const loadData = useCallback(
    async (options?: { preserveError?: boolean }) => {
      if (!accessToken) return;
      setLoading(true);
      if (!options?.preserveError) {
        setError(null);
      }
      try {
        const [sumRes, txRes] = await Promise.all([
          accountApi.getSummary(accessToken, network),
          accountApi.listTransfers(accessToken, network).catch(() => []),
        ]);
        setSummary(sumRes);
        setTransfers(txRes);

        const allAddrs: string[] = [];
        if (user?.loginAddress) allAddrs.push(user.loginAddress);
        if (sumRes.fundingAccount) allAddrs.push(sumRes.fundingAccount.address);
        for (const acc of sumRes.copyAccounts) allAddrs.push(acc.address);

        if (allAddrs.length > 0) {
          const states = await fetchHlAccountStates(network, allAddrs);
          setHlStates(states);
        }
        void refreshPortfolio();
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载账户信息失败');
      } finally {
        setLoading(false);
      }
    },
    [accessToken, network, user?.loginAddress, refreshPortfolio],
  );

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const allAccounts = useMemo(() => {
    if (!summary) return [];
    const list = [];
    if (summary.fundingAccount) list.push(summary.fundingAccount);
    list.push(...summary.copyAccounts);
    return list;
  }, [summary]);

  const activeAgentByAccount = useMemo(() => {
    const map = new Map<string, AccountSummaryResponse['activeAgents'][number]>();
    for (const agent of summary?.activeAgents ?? []) {
      map.set(agent.accountId, agent);
    }
    return map;
  }, [summary]);

  const handleProvisionFunding = async () => {
    if (!accessToken) return;
    setActionBusy('provision-funding');
    setError(null);
    setNotice(null);
    try {
      const res = await accountApi.provisionFundingAccount(accessToken, { network });
      setNotice(
        res.created
          ? `已一键开通 Privy 资金账户：${res.fundingAccount.address}`
          : `资金账户已存在：${res.fundingAccount.address}`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '开通资金账户失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleWalletDeposit = async () => {
    if (!user || !summary?.fundingAccount) return;
    const amountNum = Number(depositAmount.trim());
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setError('请输入大于 0 的充值金额 (USDC)');
      return;
    }

    const fundingAcc = summary.fundingAccount;
    const prevTransferable = getTransferableUsdc(
      hlStates[fundingAcc.address.toLowerCase()],
    );
    const isNewFunding =
      getHlTotalUsdc(hlStates[fundingAcc.address.toLowerCase()]) <= 0.0001;

    setActionBusy('wallet-deposit');
    setDepositStage(`请在钱包中确认充值 ${amountNum.toFixed(2)} USDC（0 gas）...`);
    setError(null);
    setNotice(null);
    try {
      const res = await depositUsdcViaHyperliquidWallet({
        network,
        walletMode,
        fromAddress: user.loginAddress,
        testEoaPrivateKey,
        destinationAddress: fundingAcc.address,
        amountUsdc: depositAmount.trim(),
      });

      const expectedGain = isNewFunding ? Math.max(0, Number(res.amount) - 1) : Number(res.amount);
      if (expectedGain > 0) {
        setDepositStage('充值已提交，正在等待 Hyperliquid 确认到账...');
        await waitForFundingBalance({
          network,
          address: fundingAcc.address,
          minTransferableUsdc: prevTransferable + expectedGain,
          timeoutMs: 12_000,
        });
      }

      setNotice(
        `已从主钱包 0 gas 充值 ${res.amount} USDC 至资金账户 ${shortenAddress(fundingAcc.address)}${isNewFunding ? '（首次激活将由 HL 协议扣除 1 USDC）' : ''}。`,
      );
      await loadData({ preserveError: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : '从主钱包充值失败');
    } finally {
      setActionBusy(null);
      setDepositStage(null);
    }
  };

  const openWithdrawModal = (defaultAccountId?: string) => {
    const accId = defaultAccountId || summary?.fundingAccount?.id || allAccounts[0]?.id || '';
    setWithdrawAccountId(accId);
    setWithdrawDest(user?.loginAddress ?? '');
    setWithdrawAmount('10');
    setWithdrawNonce(Date.now());
    setWithdrawOpen(true);
  };

  const withdrawPreviewMessage = useMemo(
    () =>
      buildWithdrawConfirmMessage({
        fromAccountId: withdrawAccountId || '-',
        destinationAddress: withdrawDest || '-',
        amountUsdc: withdrawAmount || '0',
        network,
        nonceOrTime: withdrawNonce,
      }),
    [withdrawAccountId, withdrawDest, withdrawAmount, network, withdrawNonce],
  );

  const handleConfirmWithdraw = async () => {
    if (!accessToken || !user) return;
    setActionBusy('withdraw');
    setError(null);
    setNotice(null);
    try {
      let signature: `0x${string}`;
      if (walletMode === 'test_eoa') {
        if (!testEoaPrivateKey) {
          throw new Error('页面已刷新，内存中的测试 EOA 私钥已清空，请返回登录页重新快捷登录以进行显式签名');
        }
        signature = await signWithTestEoa(testEoaPrivateKey, withdrawPreviewMessage);
      } else {
        signature = await signWithBrowserWallet(
          user.loginAddress as `0x${string}`,
          withdrawPreviewMessage,
        );
      }

      const res = await accountApi.withdraw(accessToken, {
        fromAccountId: withdrawAccountId,
        destinationAddress: withdrawDest.trim().toLowerCase() as `0x${string}`,
        amountUsdc: withdrawAmount.trim(),
        network,
        explicitUserSignature: signature,
        nonceOrTime: withdrawNonce,
      });

      setWithdrawOpen(false);
      setNotice(`显式签名提现已提交：${res.amountUsdc} USDC -> ${shortenAddress(res.toAddress)}（${res.status}）`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '提现提交失败');
    } finally {
      setActionBusy(null);
    }
  };

  if (!accessToken || !user) {
    return (
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">资金账户与提现管理</h2>
          <StatusBadge tone="warn">需要登录</StatusBadge>
        </div>
        <p className="card-subtitle">
          查看或开通 Privy 嵌入式资金账户、进行资金划转与显式签名提现前，请先完成 SIWE 钱包签名登录。
        </p>
        <div>
          <button type="button" className="btn btn-primary" onClick={() => setActiveTab('login')}>
            前往登录页 →
          </button>
        </div>
      </div>
    );
  }

  const loginHl = hlStates[user.loginAddress.toLowerCase()];
  const loginTotal = getHlTotalUsdc(loginHl);
  const fundingHl = summary?.fundingAccount
    ? hlStates[summary.fundingAccount.address.toLowerCase()]
    : undefined;

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">资金账户与划转管理</h1>
          <p className="page-desc">
            默认在主资金账户内统一跟单（零子账户、零划转费、零额外 1U 激活费）；仅当同币种持仓冲突时自动按需派生隔离子账户（最多 5 个），资金提现始终强制主钱包显式 EIP-191 签名。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadData()}>
            {loading ? '刷新中...' : '刷新余额与流水'}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={allAccounts.length === 0}
            onClick={() => openWithdrawModal()}
          >
            显式签名提现
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-err">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            关闭
          </button>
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

      {/* 外部登录主钱包 */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">外部登录主钱包（当前连接地址）</h2>
            <div className="card-subtitle">
              主钱包仅用于 SIWE 登录与提现显式确认；请将 USDC 转入下方 Privy 资金账户后，再划转至跟单子账户执行自动跟单。
            </div>
          </div>
          <StatusBadge tone="info">HL {network.toUpperCase()}</StatusBadge>
        </div>
        <div className="grid-4">
          <div className="stat-card">
            <span className="stat-label">主钱包地址</span>
            <div className="row-between">
              <span className="mono" style={{ fontSize: 12 }}>
                {shortenAddress(user.loginAddress)}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  await copyToClipboard(user.loginAddress);
                  setNotice('主钱包地址已复制到剪贴板');
                }}
              >
                复制
              </button>
            </div>
            <span className="stat-meta">{walletMode === 'test_eoa' ? '测试 EOA' : '浏览器钱包'}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">HL 合计余额</span>
            <span className="stat-value">
              {formatNumber(loginTotal, 2)} <small style={{ fontSize: 11 }}>USDC</small>
            </span>
            <span className="stat-meta">现货 + 永续权益</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">HL 现货 USDC</span>
            <span className="stat-value">
              {formatNumber(loginHl?.spotUsdc, 2)} <small style={{ fontSize: 11 }}>USDC</small>
            </span>
            <span className="stat-meta">刷新: {formatTime(loginHl?.fetchedAt)}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">HL 永续权益 / 可提取</span>
            <span className="stat-value">
              {formatNumber(loginHl?.perpAccountValue, 2)} <small style={{ fontSize: 11 }}>USDC</small>
            </span>
            <span className="stat-meta">可提取: {formatNumber(loginHl?.withdrawable, 2)} USDC</span>
          </div>
        </div>
      </section>

      {/* 资金账户与充值地址 */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Privy 嵌入式资金账户（充值主入口）</h2>
            <div className="card-subtitle">首次开通才绑定 Privy User，避免未充值用户产生 MAU 浪费</div>
          </div>
          {summary?.fundingAccount ? (
            <StatusBadge tone="ok">已开通 · {summary.fundingAccount.network.toUpperCase()}</StatusBadge>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={actionBusy === 'provision-funding'}
              onClick={handleProvisionFunding}
            >
              {actionBusy === 'provision-funding' ? '开通中...' : '按需开通 Privy 资金账户'}
            </button>
          )}
        </div>

        {summary?.fundingAccount ? (
          <>
            <div className="grid-4">
              <div className="stat-card" style={{ gridColumn: 'span 2' }}>
                <span className="stat-label">USDC 充值地址（Arbitrum / Hyperliquid）</span>
                <div className="row-between">
                  <span className="mono" style={{ fontSize: 13 }}>
                    {summary.fundingAccount.address}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={async () => {
                      await copyToClipboard(summary.fundingAccount!.address);
                      setNotice('充值地址已复制到剪贴板');
                    }}
                  >
                    复制地址
                  </button>
                </div>
                <span className="stat-meta">Privy Wallet ID: {summary.fundingAccount.privyWalletId ?? '-'}</span>
                {activeAgentByAccount.get(summary.fundingAccount.id) && (
                  <span className="stat-meta text-pos" style={{ marginTop: 2 }}>
                    直连下单代理已就绪：{shortenAddress(activeAgentByAccount.get(summary.fundingAccount.id)!.agentAddress)}（到期 {formatTime(activeAgentByAccount.get(summary.fundingAccount.id)!.validUntil)}）
                  </span>
                )}
              </div>

              <div className="stat-card">
                <span className="stat-label">HL 永续权益 / 可提取</span>
                <span className="stat-value">
                  {formatNumber(fundingHl?.perpAccountValue, 2)} <small style={{ fontSize: 11 }}>USDC</small>
                </span>
                <span className="stat-meta">可提取: {formatNumber(fundingHl?.withdrawable, 2)} USDC</span>
              </div>

              <div className="stat-card">
                <span className="stat-label">HL 现货 USDC 余额</span>
                <span className="stat-value">
                  {formatNumber(fundingHl?.spotUsdc, 2)} <small style={{ fontSize: 11 }}>USDC</small>
                </span>
                <span className="stat-meta">刷新: {formatTime(fundingHl?.fetchedAt)}</span>
              </div>
            </div>

            <div
              className="row-between"
              style={{
                marginTop: 12,
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-input)',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>
                  从主钱包一键充值到资金账户（0 gas）
                </span>
                <span className="text-muted" style={{ fontSize: 12 }}>
                  当前主钱包 HL 余额：{formatNumber(loginTotal, 2)} USDC；通过 EIP-712 链下签名直转（无需切链、零 gas）
                  {getHlTotalUsdc(fundingHl) <= 0.0001 ? '。资金账户首次激活由 HL 收取 1 USDC' : ''}
                </span>
              </div>
              <div className="row-gap" style={{ flexWrap: 'wrap' }}>
                <input
                  type="text"
                  className="input mono"
                  aria-label="主钱包充值金额"
                  style={{ width: 110 }}
                  value={depositAmount}
                  onChange={(e) => setDepositAmount(e.target.value)}
                  placeholder="25"
                />
                <span className="text-muted" style={{ fontSize: 12 }}>
                  USDC
                </span>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={actionBusy === 'wallet-deposit' || loginTotal <= 0}
                  onClick={() => void handleWalletDeposit()}
                >
                  {actionBusy === 'wallet-deposit'
                    ? (depositStage ?? '等待签名...')
                    : '调起钱包充值 (0 gas)'}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="empty-box">
            尚未开通资金账户，点击右上角「按需开通 Privy 资金账户」即可分配独立托管充值地址。
          </div>
        )}
      </section>

      {/* 三步极简流程与静默托管说明 */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">三步极简流程与后台静默托管</h2>
            <div className="card-subtitle">您只需完成「① 开户 → ② 充值 → ③ 跟单」，其余操作均由系统自动静默完成</div>
          </div>
          <button
            type="button"
            className={getHlTotalUsdc(fundingHl) > 0 ? 'btn btn-primary' : 'btn'}
            onClick={() => setActiveTab('whales')}
          >
            去选择锦鲤开始跟单 →
          </button>
        </div>
        <div className="grid-3" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
          <div className="stat-card">
            <span className="stat-label">第 1 步 · 一键开户</span>
            <span className="stat-value" style={{ fontSize: 15 }}>
              {summary?.fundingAccount ? '已完成' : '待开通'}
            </span>
            <span className="stat-meta">按需创建专属 Privy 资金账户，零邮箱注册</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">第 2 步 · 充值 USDC</span>
            <span className="stat-value" style={{ fontSize: 15 }}>
              {formatNumber(getHlTotalUsdc(fundingHl), 2)} USDC
            </span>
            <span className="stat-meta">向顶部资金账户地址转入 USDC 即可</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">第 3 步 · 选锦鲤智能跟单</span>
            <span className="stat-value" style={{ fontSize: 15 }}>
              静默托管
            </span>
            <span className="stat-meta">子账户分配、资金划转、API 授权与停止回收全部自动完成</span>
          </div>
        </div>
        <div className="alert alert-info" style={{ marginTop: 4 }}>
          <span>
            说明：默认情况下系统直接复用您的<strong>主资金账户</strong>统一跟单（静默签发 30 天无提币权限 API 下单代理与 0.05% Builder Fee），<strong>不再每次新建子账户或划转</strong>，避免无意义的 1 USDC 激活损耗。仅当两位锦鲤在同一币种上出现并发持仓冲突时，后台才自动按需派生隔离子账户防抵消，平仓后资金自动划回主资金账户。
          </span>
        </div>
      </section>

      {/* 系统自动管理的隔离跟单账户（只读） & 流水 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">系统自动管理的隔离跟单账户 ({summary?.copyAccounts.length ?? 0} / 5)</h2>
            <StatusBadge tone="info">后台静默维护 · 只读</StatusBadge>
          </div>
          <p className="card-subtitle">
            每个跟单对象独立地址物理隔离，避免同币种多空抵消；资金划转与代理续期均自动处理。
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>编号</th>
                  <th>子账户地址</th>
                  <th>HL 总权益 / 可用</th>
                  <th>下单代理状态</th>
                </tr>
              </thead>
              <tbody>
                {(summary?.copyAccounts ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={4} className="empty-box">
                      暂未分配跟单子账户；前往「跟单」页一键开始跟单时将由系统自动静默创建。
                    </td>
                  </tr>
                ) : (
                  summary!.copyAccounts.map((acc) => {
                    const hl = hlStates[acc.address.toLowerCase()];
                    const agent = activeAgentByAccount.get(acc.id);
                    return (
                      <tr key={acc.id}>
                        <td className="mono">#{acc.derivationIndex}</td>
                        <td className="mono">{shortenAddress(acc.address)}</td>
                        <td className="mono">
                          {formatNumber(getHlTotalUsdc(hl), 2)} / {formatNumber(hl?.withdrawable, 2)}
                        </td>
                        <td>
                          {agent ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <StatusBadge tone={resolveTone(agent.status)}>
                                已就绪 · {shortenAddress(agent.agentAddress)}
                              </StatusBadge>
                              <span className="text-muted" style={{ fontSize: 11 }}>
                                到期: {formatTime(agent.validUntil)}
                              </span>
                            </div>
                          ) : (
                            <StatusBadge tone="info">待下次跟单自动授权</StatusBadge>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* 近期资金流水 */}
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">近期资金流水</h3>
            <span className="card-subtitle">共 {transfers.length} 笔</span>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>类型</th>
                  <th>方向 (从 → 到)</th>
                  <th>金额</th>
                  <th>状态</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {transfers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-box">
                      暂无划转或提现流水
                    </td>
                  </tr>
                ) : (
                  transfers.map((tx) => (
                    <tr key={tx.id}>
                      <td>
                        <StatusBadge tone={tx.transferType === 'withdraw' ? 'warn' : 'info'}>
                          {tx.transferType}
                        </StatusBadge>
                      </td>
                      <td className="mono">
                        {shortenAddress(tx.fromAddress)} → {shortenAddress(tx.toAddress)}
                      </td>
                      <td className="mono">{formatNumber(tx.amountUsdc, 2)} USDC</td>
                      <td>
                        <StatusBadge tone={resolveTone(tx.status)}>{tx.status}</StatusBadge>
                      </td>
                      <td className="mono">{formatTime(tx.createdAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* 显式签名确认提现弹窗 */}
      {withdrawOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="显式签名提现确认">
          <div className="modal-panel">
            <div className="card-header">
              <h2 className="card-title">显式签名确认提现</h2>
              <StatusBadge tone="err">高危操作 · 必须主钱包 EIP-191 签名</StatusBadge>
            </div>

            <div className="alert alert-warn">
              <span>
                出于安全策略，任何后端 API 代理均无权发起提现；必须由您当前登录的外部主钱包 ({shortenAddress(user.loginAddress)}) 现场签署本次提现明细。
              </span>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="wd-acc">
                转出账户
              </label>
              <select
                id="wd-acc"
                className="select"
                value={withdrawAccountId}
                onChange={(e) => setWithdrawAccountId(e.target.value)}
              >
                {allAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.accountType === 'funding' ? '资金账户' : `跟单账户 #${acc.derivationIndex}`} (
                    {shortenAddress(acc.address)})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="wd-dest">
                目标接收地址 (EVM)
              </label>
              <input
                id="wd-dest"
                className="input mono"
                value={withdrawDest}
                onChange={(e) => setWithdrawDest(e.target.value)}
                placeholder="0x..."
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="wd-amount">
                提现金额 (USDC)
              </label>
              <input
                id="wd-amount"
                className="input mono"
                value={withdrawAmount}
                onChange={(e) => setWithdrawAmount(e.target.value)}
              />
            </div>

            <div>
              <div className="field-label" style={{ marginBottom: 4 }}>
                即将签署的 EIP-191 原文（Nonce: {withdrawNonce}）
              </div>
              <pre className="code-box">{withdrawPreviewMessage}</pre>
            </div>

            <div className="row-between">
              <button
                type="button"
                className="btn"
                disabled={actionBusy === 'withdraw'}
                onClick={() => setWithdrawOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={actionBusy === 'withdraw' || !withdrawAccountId || !withdrawDest}
                onClick={() => void handleConfirmWithdraw()}
              >
                {actionBusy === 'withdraw' ? '等待签名并提交...' : '签署并确认提现'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
