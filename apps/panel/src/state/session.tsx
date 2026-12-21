import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountSummaryResponse, NetworkMode, UserDto } from '@echelonfi/contracts';
import type { Hex } from 'viem';
import {
  accountApi,
  fetchHlAccountStates,
  getHlTotalUsdc,
  type HlAccountStateView,
} from '../api/services';

export type NavTabKey =
  | 'login'
  | 'funding'
  | 'whales'
  | 'copy'
  | 'research'
  | 'logs'
  | 'status';

export type WalletAuthMode = 'browser' | 'test_eoa';

export interface PortfolioSnapshot {
  loading: boolean;
  updatedAt: string | null;
  summary: AccountSummaryResponse | null;
  loginHl: HlAccountStateView | null;
  fundingHl: HlAccountStateView | null;
  copyTotalUsdc: number;
  copyCount: number;
  hlStates: Record<string, HlAccountStateView>;
}

const EMPTY_PORTFOLIO: PortfolioSnapshot = {
  loading: false,
  updatedAt: null,
  summary: null,
  loginHl: null,
  fundingHl: null,
  copyTotalUsdc: 0,
  copyCount: 0,
  hlStates: {},
};

export interface SessionState {
  network: NetworkMode;
  accessToken: string | null;
  user: UserDto | null;
  walletMode: WalletAuthMode | null;
  /** 仅当使用测试环境 EOA 快捷登录时驻留内存，绝不写入 localStorage */
  testEoaPrivateKey: Hex | null;
}

interface SessionContextValue extends SessionState {
  activeTab: NavTabKey;
  setActiveTab: (tab: NavTabKey) => void;
  setNetwork: (network: NetworkMode) => void;
  selectedWhalesForCopy: string[];
  setSelectedWhalesForCopy: (addresses: string[]) => void;
  autoBacktestOnCopyOpen: boolean;
  setAutoBacktestOnCopyOpen: (value: boolean) => void;
  goToCopyWithWhales: (addresses: string[], autoBacktest?: boolean) => void;
  portfolio: PortfolioSnapshot;
  refreshPortfolio: () => Promise<void>;
  loginSuccess: (params: {
    accessToken: string;
    user: UserDto;
    walletMode: WalletAuthMode;
    testEoaPrivateKey?: Hex | null;
  }) => void;
  logout: () => void;
}

const STORAGE_KEY = 'echelonfi.panel.session.v1';

interface PersistedSession {
  network: NetworkMode;
  accessToken: string | null;
  user: UserDto | null;
  walletMode: WalletAuthMode | null;
}

function loadPersistedSession(): PersistedSession {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { network: 'testnet', accessToken: null, user: null, walletMode: null };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSession>;
    return {
      network: parsed.network === 'mainnet' ? 'mainnet' : 'testnet',
      accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : null,
      user: parsed.user ?? null,
      walletMode:
        parsed.walletMode === 'browser' || parsed.walletMode === 'test_eoa'
          ? parsed.walletMode
          : null,
    };
  } catch {
    return { network: 'testnet', accessToken: null, user: null, walletMode: null };
  }
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>(() => {
    const saved = loadPersistedSession();
    return {
      ...saved,
      testEoaPrivateKey: null,
    };
  });

  const [activeTab, setActiveTab] = useState<NavTabKey>(() =>
    loadPersistedSession().accessToken ? 'funding' : 'login',
  );
  const [selectedWhalesForCopy, setSelectedWhalesForCopy] = useState<string[]>([]);
  const [autoBacktestOnCopyOpen, setAutoBacktestOnCopyOpen] = useState(false);
  const [portfolio, setPortfolio] = useState<PortfolioSnapshot>(EMPTY_PORTFOLIO);
  const portfolioSeqRef = useRef(0);

  const refreshPortfolio = useCallback(async () => {
    const seq = ++portfolioSeqRef.current;
    if (!state.user || !state.accessToken) {
      setPortfolio(EMPTY_PORTFOLIO);
      return;
    }

    const currentNetwork = state.network;
    const loginAddr = state.user.loginAddress.toLowerCase();
    setPortfolio((prev) => ({ ...prev, loading: true }));

    try {
      const summary = await accountApi
        .getSummary(state.accessToken, currentNetwork)
        .catch(() => null);
      if (seq !== portfolioSeqRef.current) return;

      const addrs: string[] = [loginAddr];
      if (summary?.fundingAccount) addrs.push(summary.fundingAccount.address.toLowerCase());
      for (const acc of summary?.copyAccounts ?? []) addrs.push(acc.address.toLowerCase());

      const hlStates = await fetchHlAccountStates(currentNetwork, addrs);
      if (seq !== portfolioSeqRef.current) return;

      const loginHl = hlStates[loginAddr] ?? null;
      const fundingHl = summary?.fundingAccount
        ? (hlStates[summary.fundingAccount.address.toLowerCase()] ?? null)
        : null;
      const copyTotalUsdc = (summary?.copyAccounts ?? []).reduce(
        (sum, acc) => sum + getHlTotalUsdc(hlStates[acc.address.toLowerCase()]),
        0,
      );

      setPortfolio({
        loading: false,
        updatedAt: new Date().toISOString(),
        summary,
        loginHl,
        fundingHl,
        copyTotalUsdc,
        copyCount: summary?.copyAccounts.length ?? 0,
        hlStates,
      });
    } catch {
      if (seq === portfolioSeqRef.current) {
        setPortfolio((prev) => ({ ...prev, loading: false }));
      }
    }
  }, [state.accessToken, state.network, state.user]);

  useEffect(() => {
    void refreshPortfolio();
    return () => {
      portfolioSeqRef.current += 1;
    };
  }, [refreshPortfolio]);

  useEffect(() => {
    const toPersist: PersistedSession = {
      network: state.network,
      accessToken: state.accessToken,
      user: state.user,
      walletMode: state.walletMode,
    };
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(toPersist));
    } catch {
      // 忽略浏览器隐私模式下的存储限制
    }
  }, [state.network, state.accessToken, state.user, state.walletMode]);

  const setNetwork = useCallback((network: NetworkMode) => {
    setState((prev) => ({ ...prev, network }));
  }, []);

  const goToCopyWithWhales = useCallback((addresses: string[], autoBacktest = false) => {
    const cleaned = Array.from(
      new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean)),
    );
    setSelectedWhalesForCopy(cleaned);
    setAutoBacktestOnCopyOpen(autoBacktest);
    setActiveTab('copy');
  }, []);

  const loginSuccess = useCallback(
    (params: {
      accessToken: string;
      user: UserDto;
      walletMode: WalletAuthMode;
      testEoaPrivateKey?: Hex | null;
    }) => {
      setState((prev) => ({
        ...prev,
        accessToken: params.accessToken,
        user: params.user,
        walletMode: params.walletMode,
        testEoaPrivateKey: params.testEoaPrivateKey ?? null,
      }));
    },
    [],
  );

  const logout = useCallback(() => {
    portfolioSeqRef.current += 1;
    setPortfolio(EMPTY_PORTFOLIO);
    setState((prev) => ({
      ...prev,
      accessToken: null,
      user: null,
      walletMode: null,
      testEoaPrivateKey: null,
    }));
    setActiveTab('login');
  }, []);

  return (
    <SessionContext.Provider
      value={{
        ...state,
        activeTab,
        setActiveTab,
        setNetwork,
        selectedWhalesForCopy,
        setSelectedWhalesForCopy,
        autoBacktestOnCopyOpen,
        setAutoBacktestOnCopyOpen,
        goToCopyWithWhales,
        portfolio,
        refreshPortfolio,
        loginSuccess,
        logout,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSession 必须在 SessionProvider 内部使用');
  }
  return ctx;
}
