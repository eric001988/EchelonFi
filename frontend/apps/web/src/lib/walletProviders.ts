/**
 * EIP-6963 多钱包发现与 WalletConnect v2 预留配置。
 * 零私钥接触，仅持有用户浏览器钱包插件的标准 EIP-1193 provider 引用。
 */

export interface Eip1193Provider {
  request: (args: { method: string; params?: readonly unknown[] | object }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface DiscoveredWallet {
  readonly id: string;
  readonly name: string;
  readonly rdns: string;
  readonly icon?: string;
  readonly provider: Eip1193Provider;
}

interface Eip6963ProviderInfo {
  uuid?: string;
  name?: string;
  icon?: string;
  rdns?: string;
}

interface Eip6963AnnounceEvent extends Event {
  detail?: {
    info?: Eip6963ProviderInfo;
    provider?: Eip1193Provider;
  };
}

/**
 * 预留 WalletConnect v2 / Reown Project ID（用于以后启用币安 Web3 钱包 / 手机 App 扫码）。
 * 在根 .env 中配置 VITE_WALLETCONNECT_PROJECT_ID 后即可启用。
 */
export const WALLETCONNECT_PROJECT_ID =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_WALLETCONNECT_PROJECT_ID
    ? String(import.meta.env.VITE_WALLETCONNECT_PROJECT_ID).trim()
    : "";

export const HAS_WALLETCONNECT_CONFIG = WALLETCONNECT_PROJECT_ID.length > 0;

/**
 * 发现当前浏览器中所有可用的钱包插件（EIP-6963 优先，兼容 window.okxwallet 与 window.ethereum）。
 */
export function discoverInjectedWallets(timeoutMs = 150): Promise<readonly DiscoveredWallet[]> {
  if (typeof window === "undefined") {
    return Promise.resolve([]);
  }
  const map = new Map<string, DiscoveredWallet>();

  const pushWallet = (item: DiscoveredWallet) => {
    const key = item.rdns || item.id;
    if (!map.has(key)) {
      map.set(key, item);
    }
  };

  const handleAnnounce = (ev: Event) => {
    const detail = (ev as Eip6963AnnounceEvent).detail;
    const provider = detail?.provider;
    const info = detail?.info;
    if (!provider || typeof provider.request !== "function") {
      return;
    }
    const rdns = info?.rdns?.trim() || "";
    const name = info?.name?.trim() || "浏览器钱包";
    pushWallet({
      id: info?.uuid?.trim() || rdns || name,
      name,
      rdns,
      icon: info?.icon,
      provider,
    });
  };

  window.addEventListener("eip6963:announceProvider", handleAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));

  return new Promise((resolve) => {
    window.setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", handleAnnounce);

      // 兼容尚未实现 EIP-6963 的钱包注入对象
      const win = window as unknown as {
        okxwallet?: Eip1193Provider;
        ethereum?: Eip1193Provider & {
          isMetaMask?: boolean;
          isRabby?: boolean;
          isOkxWallet?: boolean;
          isBitKeep?: boolean;
          isBinance?: boolean;
        };
      };
      if (win.okxwallet && typeof win.okxwallet.request === "function") {
        pushWallet({
          id: "legacy-okx",
          name: "OKX Web3 钱包",
          rdns: "com.okex.wallet",
          provider: win.okxwallet,
        });
      }
      if (map.size === 0 && win.ethereum && typeof win.ethereum.request === "function") {
        const eth = win.ethereum;
        const name = eth.isBinance
          ? "币安 Web3 钱包"
          : eth.isOkxWallet
            ? "OKX Web3 钱包"
            : eth.isRabby
              ? "Rabby 钱包"
              : eth.isBitKeep
                ? "Bitget Wallet"
                : eth.isMetaMask
                  ? "MetaMask"
                  : "浏览器钱包";
        pushWallet({
          id: "legacy-ethereum",
          name,
          rdns: "legacy.ethereum",
          provider: eth,
        });
      }
      resolve(Array.from(map.values()));
    }, timeoutMs);
  });
}

let activeProviderRef: Eip1193Provider | null = null;

export function setActiveWalletProvider(provider: Eip1193Provider | null): void {
  activeProviderRef = provider;
}

export function getActiveWalletProvider(): Eip1193Provider | null {
  if (activeProviderRef) {
    return activeProviderRef;
  }
  if (typeof window !== "undefined" && window.ethereum) {
    return window.ethereum as Eip1193Provider;
  }
  return null;
}
