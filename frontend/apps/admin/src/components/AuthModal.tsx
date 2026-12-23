import { Button } from "@echelonfi/ui";
import { KeyRound, Shield, Wallet, X } from "lucide-react";
import { useState } from "react";
import { issueAdminSiweNonce, validateBearerSession, verifyAdminSiwe } from "../lib/adminApi.js";
import type { AdminSession } from "../lib/adminTypes.js";

export interface AuthModalProps {
  readonly open: boolean;
  readonly session: AdminSession | null;
  readonly onClose: () => void;
  readonly onAuthenticated: (session: AdminSession) => void;
  readonly onLogout: () => void;
}

interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export function AuthModal({ open, session, onClose, onAuthenticated, onLogout }: AuthModalProps) {
  const [tab, setTab] = useState<"siwe" | "bearer">("siwe");
  const [bearerToken, setBearerToken] = useState("");
  const [walletInput, setWalletInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleSiweLogin = async () => {
    setError(null);
    setLoading(true);
    try {
      const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
      if (!eth) {
        throw new Error("未检测到浏览器钱包插件（window.ethereum），可切换至 Bearer 会话登录。");
      }
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      const addr = accounts[0];
      if (!addr) throw new Error("未获取钱包地址");
      const nonceResp = await issueAdminSiweNonce(addr);
      const signature = (await eth.request({
        method: "personal_sign",
        params: [nonceResp.message, addr],
      })) as string;
      const verified = await verifyAdminSiwe(nonceResp.message, signature);
      onAuthenticated(verified);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "SIWE 登录失败");
    } finally {
      setLoading(false);
    }
  };

  const handleBearerSubmit = async () => {
    setError(null);
    const trimmed = bearerToken.trim();
    if (!trimmed) {
      setError("请输入管理员 Bearer JWT 会话令牌");
      return;
    }
    setLoading(true);
    try {
      const verified = await validateBearerSession(trimmed, walletInput.trim() || undefined);
      onAuthenticated(verified);
      setBearerToken("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bearer 会话校验失败");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="管理员登录态管理"
    >
      <div className="w-full max-w-md rounded-xl border border-ops-border-strong bg-ops-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-ops-border px-5 py-4">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-ops-teal" />
            <h3 className="text-sm font-semibold text-terminal-text">管理员会话鉴权</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭登录弹窗"
            className="rounded p-1 text-terminal-muted hover:bg-ops-panel-alt hover:text-terminal-text cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {session && (
            <div className="rounded-lg border border-ops-ok/40 bg-ops-ok/10 p-3 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ops-ok">当前会话有效</span>
                <span className="font-mono uppercase text-[10px] text-terminal-muted">
                  {session.authMode}
                </span>
              </div>
              <div className="font-mono text-[11px] break-all text-terminal-text">
                {session.walletAddress}
              </div>
              <div className="flex items-center justify-between pt-1">
                <span className="text-terminal-muted">角色：{session.roles.join(", ")}</span>
                <Button
                  variant="danger"
                  className="px-2 py-1 text-xs"
                  onClick={() => {
                    onLogout();
                    onClose();
                  }}
                >
                  注销会话
                </Button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-1 rounded-lg border border-ops-border bg-ops-canvas p-1">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setTab("siwe");
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors cursor-pointer ${
                tab === "siwe"
                  ? "bg-ops-panel-alt text-terminal-text"
                  : "text-terminal-muted hover:text-terminal-text"
              }`}
            >
              <Wallet className="h-3.5 w-3.5" />
              SIWE 签名登录
            </button>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setTab("bearer");
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors cursor-pointer ${
                tab === "bearer"
                  ? "bg-ops-panel-alt text-terminal-text"
                  : "text-terminal-muted hover:text-terminal-text"
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              Bearer 会话
            </button>
          </div>

          {tab === "siwe" ? (
            <div className="space-y-3">
              <p className="leading-relaxed text-terminal-muted">
                调用{" "}
                <span className="font-mono text-terminal-text">AuthService/IssueSiweNonce</span> 与{" "}
                <span className="font-mono text-terminal-text">VerifySiwe</span>{" "}
                签发管理员会话令牌（仅存内存，不落盘）。
              </p>
              <Button
                variant="primary"
                className="w-full"
                onClick={() => void handleSiweLogin()}
                disabled={loading}
              >
                {loading ? "等待钱包签名…" : "连接管理员钱包并签名"}
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <label htmlFor="admin-bearer-wallet" className="text-terminal-muted">
                  标识标签 / 钱包地址（可选）
                </label>
                <input
                  id="admin-bearer-wallet"
                  type="text"
                  value={walletInput}
                  onChange={(e) => setWalletInput(e.target.value)}
                  placeholder="例如：0xAdmin... 或 ops-oncall"
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="admin-bearer-token" className="text-terminal-muted">
                  管理员 Bearer 会话令牌（仅内存持有）
                </label>
                <textarea
                  id="admin-bearer-token"
                  rows={3}
                  value={bearerToken}
                  onChange={(e) => setBearerToken(e.target.value)}
                  placeholder="粘贴 RS256 管理员 JWT…"
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
              </div>
              <Button
                variant="primary"
                className="w-full"
                onClick={() => void handleBearerSubmit()}
                disabled={loading}
              >
                {loading ? "校验会话中…" : "验证并挂载 Bearer 会话"}
              </Button>
            </div>
          )}

          {error && (
            <div className="rounded-md border border-ops-p0/40 bg-ops-p0/10 px-3 py-2 text-ops-p0">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
