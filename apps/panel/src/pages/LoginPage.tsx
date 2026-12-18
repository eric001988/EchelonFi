import { useState } from 'react';
import { accountApi } from '../api/services';
import { StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import { formatTime, shortenAddress } from '../utils/format';
import {
  connectBrowserWallet,
  createTestEphemeralEoa,
  signWithBrowserWallet,
  signWithTestEoa,
} from '../utils/wallet';

export function LoginPage() {
  const { network, user, walletMode, accessToken, loginSuccess, logout, setActiveTab } = useSession();

  const [loadingMode, setLoadingMode] = useState<'browser' | 'test_eoa' | null>(null);
  const [customTestPk, setCustomTestPk] = useState('');
  const [showCustomPk, setShowCustomPk] = useState(false);
  const [siwePreview, setSiwePreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  /** 浏览器钱包 SIWE 一次签名登录 */
  const handleBrowserLogin = async () => {
    setError(null);
    setSuccessMsg(null);
    setLoadingMode('browser');
    try {
      const { address, chainId } = await connectBrowserWallet();
      const challenge = await accountApi.requestSiweNonce({ address, chainId });
      setSiwePreview(challenge.message);

      const signature = await signWithBrowserWallet(address, challenge.message);
      const verified = await accountApi.verifySiwe({
        address,
        chainId,
        message: challenge.message,
        signature,
      });

      loginSuccess({
        accessToken: verified.accessToken,
        user: verified.user,
        walletMode: 'browser',
        testEoaPrivateKey: null,
      });
      setSuccessMsg(`浏览器钱包 SIWE 登录成功：${shortenAddress(verified.user.loginAddress)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '浏览器钱包登录失败');
    } finally {
      setLoadingMode(null);
    }
  };

  /** 测试环境 EOA 快捷验证登录（纯本地内存签名，不持久化私钥） */
  const handleTestEoaLogin = async () => {
    setError(null);
    setSuccessMsg(null);
    setLoadingMode('test_eoa');
    try {
      const eoa = createTestEphemeralEoa(showCustomPk && customTestPk.trim() ? customTestPk : undefined);
      const chainId = network === 'mainnet' ? 42161 : 421614;
      const challenge = await accountApi.requestSiweNonce({
        address: eoa.address,
        chainId,
      });
      setSiwePreview(challenge.message);

      const signature = await signWithTestEoa(eoa.privateKey, challenge.message);
      const verified = await accountApi.verifySiwe({
        address: eoa.address,
        chainId,
        message: challenge.message,
        signature,
      });

      loginSuccess({
        accessToken: verified.accessToken,
        user: verified.user,
        walletMode: 'test_eoa',
        testEoaPrivateKey: eoa.privateKey,
      });
      setCustomTestPk('');
      setSuccessMsg(`测试环境 EOA 验证登录成功：${shortenAddress(verified.user.loginAddress)}（零 Privy MAU 消耗）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '测试 EOA 登录失败');
    } finally {
      setLoadingMode(null);
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">身份认证与 SIWE 登录</h1>
          <p className="page-desc">
            支持任意 EVM 链浏览器钱包 SIWE 一次签名登录（自签发 RS256 JWT，登录过程 0 Privy MAU 消耗）与测试环境 EOA 快捷验证。
          </p>
        </div>
        {user && (
          <div className="header-actions">
            <button type="button" className="btn btn-primary" onClick={() => setActiveTab('funding')}>
              进入资金账户管理 →
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="alert alert-err">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}

      {successMsg && (
        <div className="alert alert-ok">
          <span>{successMsg}</span>
          <button type="button" className="btn btn-sm" onClick={() => setSuccessMsg(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">方式 A · 浏览器钱包 SIWE 登录</h2>
            <StatusBadge tone="info">EIP-4361 / 191</StatusBadge>
          </div>
          <p className="card-subtitle">
            连接 MetaMask、Rabby 等 EIP-1193 钱包，向 account-service (4102) 请求一次性 Nonce 挑战并完成一次签名。
          </p>
          <div className="code-box">
            流程：connectBrowserWallet() → POST /v1/auth/siwe/nonce → personal_sign → POST /v1/auth/siwe/verify
          </div>
          <div className="row-gap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={loadingMode !== null}
              onClick={handleBrowserLogin}
            >
              {loadingMode === 'browser' ? '正在请求签名...' : '连接浏览器钱包并签名登录'}
            </button>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">方式 B · 测试环境 EOA 快捷验证登录</h2>
            <StatusBadge tone="warn">仅限联调/测试环境</StatusBadge>
          </div>
          <p className="card-subtitle">
            在浏览器内存临时生成或导入测试 EOA 签名完成标准 SIWE 校验，用于无钱包扩展环境快速验证全链路。私钥仅驻留内存，刷新后自动销毁。
          </p>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={showCustomPk}
              onChange={(e) => setShowCustomPk(e.target.checked)}
            />
            使用指定测试 EOA 私钥（留空则自动生成随机测试 EOA）
          </label>

          {showCustomPk && (
            <div className="field">
              <label className="field-label" htmlFor="test-eoa-pk">
                测试 EOA 私钥（0x 开头 64 位十六进制，仅本地内存签名）
              </label>
              <input
                id="test-eoa-pk"
                type="password"
                className="input mono"
                placeholder="0x..."
                value={customTestPk}
                onChange={(e) => setCustomTestPk(e.target.value)}
                autoComplete="off"
              />
            </div>
          )}

          <div className="row-gap">
            <button
              type="button"
              className="btn btn-amber"
              disabled={loadingMode !== null}
              onClick={handleTestEoaLogin}
            >
              {loadingMode === 'test_eoa' ? '正在验证签名...' : '一键测试 EOA 快捷登录'}
            </button>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">当前会话凭证状态</h2>
          <StatusBadge tone={accessToken ? 'ok' : 'muted'}>
            {accessToken ? '已认证 (Bearer JWT)' : '未登录'}
          </StatusBadge>
        </div>

        {user ? (
          <div className="grid-4">
            <div className="stat-card">
              <span className="stat-label">用户 ID</span>
              <span className="mono" style={{ fontSize: 12 }}>
                {user.id}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">主钱包地址</span>
              <span className="mono" style={{ fontSize: 12 }}>
                {user.loginAddress}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Privy 用户绑定</span>
              <span className="mono" style={{ fontSize: 12 }}>
                {user.privyUserId ?? '未开通（按需延迟绑定）'}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">认证方式 / 创建时间</span>
              <span className="mono" style={{ fontSize: 12 }}>
                {walletMode === 'test_eoa' ? '测试 EOA' : '浏览器钱包'} · {formatTime(user.createdAt)}
              </span>
            </div>
          </div>
        ) : (
          <div className="empty-box">尚未建立登录会话，请任选上方一种方式完成 SIWE 签名验证。</div>
        )}

        {user && (
          <div className="row-between">
            <span className="text-muted mono" style={{ fontSize: 11.5 }}>
              JWT 令牌前缀: {accessToken ? `${accessToken.slice(0, 28)}...` : '-'}
            </span>
            <button type="button" className="btn btn-danger btn-sm" onClick={logout}>
              清除当前会话并退出
            </button>
          </div>
        )}

        {siwePreview && (
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>
              最近一次 SIWE 挑战原文
            </div>
            <pre className="code-box">{siwePreview}</pre>
          </div>
        )}
      </section>
    </>
  );
}
