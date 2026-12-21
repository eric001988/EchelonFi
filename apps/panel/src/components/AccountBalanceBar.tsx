import { getHlTotalUsdc } from '../api/services';
import { useSession } from '../state/session';
import { formatNumber, shortenAddress } from '../utils/format';

export function AccountBalanceBar() {
  const { user, network, portfolio, refreshPortfolio, setActiveTab } = useSession();

  if (!user) return null;

  const loginTotal = getHlTotalUsdc(portfolio.loginHl);
  const fundingAccount = portfolio.summary?.fundingAccount ?? null;
  const fundingTotal = getHlTotalUsdc(portfolio.fundingHl);
  const needFundingAlert =
    loginTotal > 0 && (!fundingAccount || (fundingTotal === 0 && portfolio.copyTotalUsdc === 0));

  return (
    <div className="balance-bar" aria-label="全站账户资金概览">
      <div className="balance-bar-items">
        <div className="balance-chip">
          <span className="balance-chip-label">
            主地址 ({shortenAddress(user.loginAddress)})
          </span>
          <span className="balance-chip-val mono">
            {formatNumber(loginTotal, 2)} <small>USDC</small>
          </span>
          <span className="balance-chip-sub mono">
            现货 {formatNumber(portfolio.loginHl?.spotUsdc, 2)} · 永续{' '}
            {formatNumber(portfolio.loginHl?.perpAccountValue, 2)}
          </span>
        </div>

        <div className="balance-chip">
          <span className="balance-chip-label">
            Privy 资金账户 ({fundingAccount ? shortenAddress(fundingAccount.address) : '未开通'})
          </span>
          <span className="balance-chip-val mono">
            {formatNumber(fundingTotal, 2)} <small>USDC</small>
          </span>
          <span className="balance-chip-sub mono">
            现货 {formatNumber(portfolio.fundingHl?.spotUsdc, 2)} · 永续{' '}
            {formatNumber(portfolio.fundingHl?.perpAccountValue, 2)}
          </span>
        </div>

        <div className="balance-chip">
          <span className="balance-chip-label">跟单子账户 ({portfolio.copyCount} / 5)</span>
          <span className="balance-chip-val mono">
            {formatNumber(portfolio.copyTotalUsdc, 2)} <small>USDC</small>
          </span>
          <span className="balance-chip-sub">HL {network.toUpperCase()}</span>
        </div>
      </div>

      <div className="balance-bar-actions">
        {needFundingAlert && (
          <button
            type="button"
            className="balance-alert-btn"
            onClick={() => setActiveTab('funding')}
          >
            {fundingAccount ? '资金账户余额为 0 · 前往资金页' : '尚未开通资金账户 · 前往资金页'}
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm"
          disabled={portfolio.loading}
          onClick={() => void refreshPortfolio()}
        >
          {portfolio.loading ? '刷新中...' : '刷新资金'}
        </button>
      </div>
    </div>
  );
}
