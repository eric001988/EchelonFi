import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AccountSummaryResponse, TransferDto } from '@echelonfi/contracts';
import { accountApi, fetchHlAccountStates, type HlAccountStateView } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import { copyToClipboard, formatNumber, formatTime, shortenAddress } from '../utils/format';
import {
  buildWithdrawConfirmMessage,
  signWithBrowserWallet,
  signWithTestEoa,
} from '../utils/wallet';

export function FundingPage() {
  const { network, accessToken, user, walletMode, testEoaPrivateKey, setActiveTab } = useSession();

  const [summary, setSummary] = useState<AccountSummaryResponse | null>(null);
  const [transfers, setTransfers] = useState<TransferDto[]>([]);
  const [hlStates, setHlStates] = useState<Record<string, HlAccountStateView>>({});
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 创建跟单账户参数
  const [initialFundUsdc, setInitialFundUsdc] = useState('25');
  const [authorizeAgent, setAuthorizeAgent] = useState(true);
  const [approveBuilderFee, setApproveBuilderFee] = useState(true);

  // 内部划转参数
  const [fromAccountId, setFromAccountId] = useState('');
  const [toAccountId, setToAccountId] = useState('');
  const [transferAmount, setTransferAmount] = useState('20');

  // 显式签名确认提现弹窗状态
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawAccountId, setWithdrawAccountId] = useState('');
  const [withdrawDest, setWithdrawDest] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('10');
  const [withdrawNonce, setWithdrawNonce] = useState<number>(() => Date.now());

  const loadData = useCallback(async () => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const [sumRes, txRes] = await Promise.all([
        accountApi.getSummary(accessToken, network),
        accountApi.listTransfers(accessToken, network).catch(() => []),
      ]);
      setSummary(sumRes);
      setTransfers(txRes);

      const allAddrs: string[] = [];
      if (sumRes.fundingAccount) allAddrs.push(sumRes.fundingAccount.address);
      for (const acc of sumRes.copyAccounts) allAddrs.push(acc.address);

      if (allAddrs.length > 0) {
        const states = await fetchHlAccountStates(network, allAddrs);
        setHlStates(states);
      }

      if (sumRes.fundingAccount && !fromAccountId) {
        setFromAccountId(sumRes.fundingAccount.id);
      }
      if (sumRes.copyAccounts[0] && !toAccountId) {
        setToAccountId(sumRes.copyAccounts[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载账户信息失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, network, fromAccountId, toAccountId]);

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
          ? `已按需开通 Privy 资金账户：${res.fundingAccount.address}`
          : `资金账户已存在：${res.fundingAccount.address}`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '开通资金账户失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleCreateCopyAccount = async () => {
    if (!accessToken) return;
    setActionBusy('create-copy');
    setError(null);
    setNotice(null);
    try {
      const created = await accountApi.createCopyAccount(accessToken, {
        network,
        initialFundUsdc: initialFundUsdc.trim() || undefined,
        authorizeAgent,
        approveBuilderFee,
      });
      setNotice(`已创建跟单子账户 #${created.derivationIndex}：${shortenAddress(created.address)}`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建跟单账户失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleInitializeCopy = async (accountId: string) => {
    if (!accessToken) return;
    setActionBusy(`init-${accountId}`);
    setError(null);
    setNotice(null);
    try {
      await accountApi.initializeCopyAccount(accessToken, accountId, {
        authorizeAgent: true,
        approveBuilderFee: true,
      });
      setNotice('跟单账户 API 代理授权与 0.05% Builder Fee 批准已完成');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化跟单账户失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRotateAgent = async (accountId: string) => {
    if (!accessToken) return;
    setActionBusy(`rotate-${accountId}`);
    setError(null);
    setNotice(null);
    try {
      const rotated = await accountApi.rotateApiAgent(accessToken, {
        accountId,
        validDays: 30,
        baseName: 'echelon',
      });
      setNotice(`API 代理已轮换为：${shortenAddress(rotated.agentAddress)}（有效期至 ${formatTime(rotated.validUntil)}）`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '轮换 API 钱包失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accessToken) return;
    if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) {
      setError('请选择不同的转出账户与转入账户');
      return;
    }
    setActionBusy('transfer');
    setError(null);
    setNotice(null);
    try {
      const res = await accountApi.transferFunds(accessToken, {
        fromAccountId,
        toAccountId,
        amountUsdc: transferAmount.trim(),
        network,
      });
      setNotice(`账户内部划转已提交：${res.amountUsdc} USDC（状态 ${res.status}）`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '内部划转失败');
    } finally {
      setActionBusy(null);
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

  const fundingHl = summary?.fundingAccount
    ? hlStates[summary.fundingAccount.address.toLowerCase()]
    : undefined;

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">资金账户与划转管理</h1>
          <p className="page-desc">
            按需开通 Privy 资金账户与最多 5 个跟单子账户；资金账户负责充值与主钱包显式签名提现，API 钱包仅限无提现权限的跟单下单。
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
        ) : (
          <div className="empty-box">
            尚未开通资金账户，点击右上角「按需开通 Privy 资金账户」即可分配独立托管充值地址。
          </div>
        )}
      </section>

      {/* 跟单账户列表（最多 5 个）与创建 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">跟单独立子账户 ({summary?.copyAccounts.length ?? 0} / 5)</h2>
            <StatusBadge tone={(summary?.copyAccounts.length ?? 0) >= 5 ? 'warn' : 'info'}>
              单用户上限 5 个
            </StatusBadge>
          </div>
          <p className="card-subtitle">
            每个跟单子账户拥有独立 Hyperliquid 地址与 30 天有效期 API 代理钱包，持仓严格物理隔离互不抵消。
          </p>

          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="init-fund-usdc">
                初始划转资金 (USDC，可选)
              </label>
              <input
                id="init-fund-usdc"
                className="input mono"
                value={initialFundUsdc}
                onChange={(e) => setInitialFundUsdc(e.target.value)}
                placeholder="25"
              />
            </div>
            <div className="field" style={{ justifyContent: 'flex-end', gap: 6 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={authorizeAgent}
                  onChange={(e) => setAuthorizeAgent(e.target.checked)}
                />
                自动签发 30 天 API 代理 (ApproveAgent)
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={approveBuilderFee}
                  onChange={(e) => setApproveBuilderFee(e.target.checked)}
                />
                批准 0.05% Builder Fee
              </label>
            </div>
          </div>

          <div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={actionBusy === 'create-copy' || (summary?.copyAccounts.length ?? 0) >= 5}
              onClick={handleCreateCopyAccount}
            >
              {actionBusy === 'create-copy' ? '创建中...' : '+ 新建跟单子账户'}
            </button>
          </div>

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>索引</th>
                  <th>子账户地址</th>
                  <th>永续权益 / 可用</th>
                  <th>API 代理状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(summary?.copyAccounts ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-box">
                      暂无跟单子账户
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
                          {formatNumber(hl?.perpAccountValue, 2)} / {formatNumber(hl?.withdrawable, 2)}
                        </td>
                        <td>
                          {agent ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <StatusBadge tone={resolveTone(agent.status)}>
                                {agent.status} · {shortenAddress(agent.agentAddress)}
                              </StatusBadge>
                              <span className="text-muted" style={{ fontSize: 11 }}>
                                到期: {formatTime(agent.validUntil)}
                              </span>
                            </div>
                          ) : (
                            <StatusBadge tone="warn">未初始化</StatusBadge>
                          )}
                        </td>
                        <td>
                          <div className="row-gap">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={actionBusy === `init-${acc.id}`}
                              onClick={() => void handleInitializeCopy(acc.id)}
                            >
                              初始化
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={actionBusy === `rotate-${acc.id}`}
                              onClick={() => void handleRotateAgent(acc.id)}
                            >
                              轮换密钥
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => openWithdrawModal(acc.id)}
                            >
                              提现
                            </button>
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

        {/* 账户内部划转 & 流水 */}
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">账户间内部划转 (资金账户 ↔ 跟单账户)</h2>
            <StatusBadge tone="info">HL sendAsset</StatusBadge>
          </div>
          <form onSubmit={handleTransfer} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="transfer-from">
                  转出账户
                </label>
                <select
                  id="transfer-from"
                  className="select"
                  value={fromAccountId}
                  onChange={(e) => setFromAccountId(e.target.value)}
                >
                  <option value="">请选择账户</option>
                  {allAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.accountType === 'funding' ? '资金账户' : `跟单账户 #${acc.derivationIndex}`} (
                      {shortenAddress(acc.address)})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="transfer-to">
                  转入账户
                </label>
                <select
                  id="transfer-to"
                  className="select"
                  value={toAccountId}
                  onChange={(e) => setToAccountId(e.target.value)}
                >
                  <option value="">请选择账户</option>
                  {allAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.accountType === 'funding' ? '资金账户' : `跟单账户 #${acc.derivationIndex}`} (
                      {shortenAddress(acc.address)})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="transfer-amount">
                  划转金额 (USDC)
                </label>
                <input
                  id="transfer-amount"
                  className="input mono"
                  value={transferAmount}
                  onChange={(e) => setTransferAmount(e.target.value)}
                  required
                />
              </div>
            </div>
            <div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={actionBusy === 'transfer' || allAccounts.length < 2}
              >
                {actionBusy === 'transfer' ? '划转提交中...' : '确认内部划转'}
              </button>
            </div>
          </form>

          <div className="card-header" style={{ marginTop: 4 }}>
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
