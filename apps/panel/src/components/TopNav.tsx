import { useSession, type NavTabKey } from '../state/session';
import { shortenAddress } from '../utils/format';
import { StatusBadge } from './StatusBadge';

const NAV_ITEMS: ReadonlyArray<{ key: NavTabKey; label: string }> = [
  { key: 'login', label: '1. 登录' },
  { key: 'funding', label: '2. 资金' },
  { key: 'whales', label: '3. 鲸鱼' },
  { key: 'copy', label: '4. 跟单' },
  { key: 'research', label: '5. AI 量化与审批' },
  { key: 'logs', label: '6. 日志' },
  { key: 'status', label: '7. 系统状态' },
];

export function TopNav() {
  const { network, setNetwork, activeTab, setActiveTab, user, walletMode, logout } = useSession();

  return (
    <header className="top-nav">
      <div className="brand-group">
        <span className="brand-mark">EF</span>
        <div>
          <div className="brand-title">EchelonFi 雁阵量化终端</div>
        </div>
        <span className="brand-sub">非托管跟单 · 端口 5180</span>
      </div>

      <nav className="nav-tabs" aria-label="主导航">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`nav-tab ${activeTab === item.key ? 'active' : ''}`}
            onClick={() => setActiveTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div className="nav-right">
        <div className="network-switch" role="group" aria-label="网络环境切换">
          <button
            type="button"
            className={`network-btn ${network === 'testnet' ? 'active-testnet' : ''}`}
            onClick={() => setNetwork('testnet')}
            title="切换至 Hyperliquid Testnet"
          >
            Testnet
          </button>
          <button
            type="button"
            className={`network-btn ${network === 'mainnet' ? 'active-mainnet' : ''}`}
            onClick={() => setNetwork('mainnet')}
            title="切换至 Hyperliquid Mainnet"
          >
            Mainnet
          </button>
        </div>

        <StatusBadge tone={network === 'testnet' ? 'warn' : 'ok'}>
          <span className={`dot ${network === 'testnet' ? 'warn' : 'ok'}`} />
          {network === 'testnet' ? 'TESTNET 测试网' : 'MAINNET 主网'}
        </StatusBadge>

        {user ? (
          <div className="wallet-pill">
            <span className="dot ok" />
            <span className="mono">{shortenAddress(user.loginAddress)}</span>
            <StatusBadge tone={walletMode === 'test_eoa' ? 'warn' : 'info'}>
              {walletMode === 'test_eoa' ? '测试 EOA' : '浏览器钱包'}
            </StatusBadge>
            <button type="button" className="btn btn-sm" onClick={logout}>
              退出
            </button>
          </div>
        ) : (
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setActiveTab('login')}>
            未登录 · 去连接
          </button>
        )}
      </div>
    </header>
  );
}
