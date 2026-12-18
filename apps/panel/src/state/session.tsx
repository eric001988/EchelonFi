import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { NetworkMode, UserDto } from '@echelonfi/contracts';
import type { Hex } from 'viem';

export type NavTabKey =
  | 'login'
  | 'funding'
  | 'whales'
  | 'copy'
  | 'research'
  | 'logs'
  | 'status';

export type WalletAuthMode = 'browser' | 'test_eoa';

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
