import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_CHAIN_ID_HEX = "0x66eee"; // Arbitrum Sepolia (421614)

function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1"
  );
}

function readDevWalletPrivateKey() {
  const fromEnv = process.env.DEV_WALLET_PRIVATE_KEY?.trim();
  if (fromEnv) return fromEnv;
  for (const filename of [".env.secrets", ".env"]) {
    try {
      const raw = readFileSync(path.join(REPO_ROOT, filename), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (trimmed.startsWith("DEV_WALLET_PRIVATE_KEY=")) {
          const val = trimmed.slice("DEV_WALLET_PRIVATE_KEY=".length).trim();
          return val.replace(/^["']|["']$/g, "");
        }
      }
    } catch {
      // 文件不存在时继续回退
    }
  }
  return "";
}

function normalizePrivateKey(raw) {
  if (!raw) return null;
  const cleaned = raw.startsWith("0x") || raw.startsWith("0X") ? raw : `0x${raw}`;
  return /^0x[0-9a-fA-F]{64}$/.test(cleaned) ? cleaned : null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 128 * 1024) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function hexToUtf8(input) {
  if (typeof input !== "string") return "";
  if (/^0x[0-9a-fA-F]+$/.test(input) && input.length % 2 === 0) {
    return Buffer.from(input.slice(2), "hex").toString("utf8");
  }
  return input;
}

/**
 * Vite dev-only 本机测试网签名桥插件（严禁用于 build / preview）。
 * 私钥仅留在本机 Node 进程内存中，绝不进入浏览器 JS 或服务端日志；
 * eth_signTypedData_v4 硬限制仅允许 HyperliquidSignTransaction + hyperliquidChain=Testnet。
 */
export function devTestnetWalletPlugin() {
  return {
    name: "echelonfi-dev-testnet-wallet",
    apply: "serve",
    configureServer(server) {
      let cachedAccountPromise = null;
      const getAccount = async () => {
        if (!cachedAccountPromise) {
          cachedAccountPromise = (async () => {
            const pk = normalizePrivateKey(readDevWalletPrivateKey());
            if (!pk) return null;
            const { privateKeyToAccount } = await import("viem/accounts");
            return privateKeyToAccount(pk);
          })();
        }
        return cachedAccountPromise;
      };

      server.middlewares.use("/__dev_wallet/", async (req, res, next) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          sendJson(res, 403, { error: "loopback only" });
          return;
        }
        const subPath = (req.url || "").split("?")[0];
        const account = await getAccount().catch(() => null);
        if (!account) {
          if (subPath === "/info" || subPath === "info") {
            sendJson(res, 200, { enabled: false });
            return;
          }
          sendJson(res, 404, { error: "dev wallet not configured" });
          return;
        }

        if (req.method === "GET" && (subPath === "/info" || subPath === "info")) {
          sendJson(res, 200, {
            enabled: true,
            address: account.address,
            chainIdHex: DEFAULT_CHAIN_ID_HEX,
            network: "testnet",
          });
          return;
        }

        if (
          req.method === "POST" &&
          (subPath === "/personal_sign" || subPath === "personal_sign")
        ) {
          try {
            const body = await readJsonBody(req);
            const message = hexToUtf8(String(body.message ?? ""));
            if (!message) {
              sendJson(res, 400, { error: "message required" });
              return;
            }
            const signature = await account.signMessage({ message });
            sendJson(res, 200, { signature });
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : "sign failed" });
          }
          return;
        }

        if (
          req.method === "POST" &&
          (subPath === "/sign_typed_data" || subPath === "sign_typed_data")
        ) {
          try {
            const body = await readJsonBody(req);
            const parsed =
              typeof body.typedData === "string" ? JSON.parse(body.typedData) : body.typedData;
            const domainName = parsed?.domain?.name;
            const hlChain = parsed?.message?.hyperliquidChain;
            if (domainName !== "HyperliquidSignTransaction" || hlChain !== "Testnet") {
              sendJson(res, 403, {
                error: "dev wallet only allows HyperliquidSignTransaction on Testnet",
              });
              return;
            }
            const { EIP712Domain: _ignored, ...typesWithoutDomain } = parsed.types ?? {};
            const signature = await account.signTypedData({
              domain: parsed.domain,
              types: typesWithoutDomain,
              primaryType: parsed.primaryType,
              message: parsed.message,
            });
            sendJson(res, 200, { signature });
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : "typed sign failed" });
          }
          return;
        }

        next();
      });
    },
  };
}
