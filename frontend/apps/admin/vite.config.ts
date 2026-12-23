import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { devTestnetWalletPlugin } from "../../scripts/devWalletVitePlugin.mjs";

const gatewayTarget = process.env.VITE_GATEWAY_URL ?? "http://127.0.0.1:4200";

const proxyConfig = {
  "/.well-known/jwks.json": {
    target: gatewayTarget,
    changeOrigin: true,
  },
  "/health": {
    target: gatewayTarget,
    changeOrigin: true,
  },
  "/ws/stream": {
    target: gatewayTarget,
    changeOrigin: true,
    ws: true,
  },
  "/echelon.public.": {
    target: gatewayTarget,
    changeOrigin: true,
  },
  "/echelon.admin.": {
    target: gatewayTarget,
    changeOrigin: true,
  },
  "/echelon.stream.": {
    target: gatewayTarget,
    changeOrigin: true,
    ws: true,
  },
};

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), ...(command === "serve" ? [devTestnetWalletPlugin()] : [])],
  server: {
    host: "127.0.0.1",
    port: 5281,
    strictPort: true,
    proxy: proxyConfig,
  },
  preview: {
    host: "127.0.0.1",
    port: 5281,
    strictPort: true,
    proxy: proxyConfig,
  },
}));
