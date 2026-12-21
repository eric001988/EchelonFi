import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const gatewayTarget = process.env.VITE_GATEWAY_URL ?? "http://127.0.0.1:4200";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5281,
    strictPort: true,
    proxy: {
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
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 5281,
    strictPort: true,
  },
});
