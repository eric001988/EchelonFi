/**
 * 仅开发环境（import.meta.env.DEV）挂载：
 * 探测 Vite 本地签名桥 /__dev_wallet/info，若 .env 配置了 DEV_WALLET_PRIVATE_KEY，
 * 则注册标准 EIP-6963 Dev Testnet Wallet 并在无真实插件时回填 window.ethereum。
 * 浏览器全程不接触私钥；eth_signTypedData_v4 由 Node 端硬限定仅允许 Testnet。
 */

interface DevWalletInfo {
  readonly enabled: boolean;
  readonly address?: string;
  readonly chainIdHex?: string;
}

const DEV_WALLET_RDNS = "pro.echelonfi.dev-testnet-wallet";
const DEV_WALLET_NAME = "Dev Testnet Wallet";
const DEV_WALLET_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0e14'/%3E%3Cpath d='M8 16h16M16 8v16' stroke='%232dd4bf' stroke-width='3' stroke-linecap='round'/%3E%3C/svg%3E";

async function postDevJson<T>(url: string, body: unknown): Promise<T> {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await resp.json().catch(() => ({}))) as T & { error?: string };
  if (!resp.ok) {
    throw new Error(data.error ?? `Dev wallet request failed (HTTP ${resp.status})`);
  }
  return data;
}

let installed = false;

export async function installDevTestnetWalletIfEnabled(): Promise<void> {
  if (!import.meta.env.DEV || typeof window === "undefined" || installed) {
    return;
  }
  let info: DevWalletInfo;
  try {
    const resp = await fetch("/__dev_wallet/info", { cache: "no-store" });
    if (!resp.ok) return;
    info = (await resp.json()) as DevWalletInfo;
  } catch {
    return;
  }
  if (!info.enabled || !info.address) {
    return;
  }

  let chainIdHex = info.chainIdHex ?? "0x66eee";
  const accountAddress = info.address;

  const provider = {
    isDevTestnetWallet: true,
    async request(args: { method: string; params?: unknown[] }): Promise<unknown> {
      switch (args.method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [accountAddress];
        case "eth_chainId":
          return chainIdHex;
        case "net_version":
          return String(Number.parseInt(chainIdHex, 16));
        case "wallet_switchEthereumChain": {
          const target = (args.params?.[0] as { chainId?: string } | undefined)?.chainId;
          if (target === "0x66eee" || target === "0xa4b1") {
            chainIdHex = target;
            return null;
          }
          throw Object.assign(new Error(`Dev wallet unsupported chain: ${String(target)}`), {
            code: 4902,
          });
        }
        case "wallet_addEthereumChain":
          return null;
        case "personal_sign": {
          const message = String(args.params?.[0] ?? "");
          const res = await postDevJson<{ signature: string }>("/__dev_wallet/personal_sign", {
            message,
          });
          return res.signature;
        }
        case "eth_signTypedData_v4": {
          const rawTyped = args.params?.[1] ?? args.params?.[0];
          const res = await postDevJson<{ signature: string }>("/__dev_wallet/sign_typed_data", {
            typedData: rawTyped,
          });
          return res.signature;
        }
        default:
          throw new Error(`Dev wallet does not support method: ${args.method}`);
      }
    },
  };

  installed = true;
  const win = window as unknown as { ethereum?: unknown };
  if (!win.ethereum) {
    win.ethereum = provider;
  }
  const detail = {
    info: {
      uuid: DEV_WALLET_RDNS,
      name: DEV_WALLET_NAME,
      icon: DEV_WALLET_ICON,
      rdns: DEV_WALLET_RDNS,
    },
    provider,
  };
  const announce = () => {
    window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  };
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
}
