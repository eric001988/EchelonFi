import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./index.css";

async function bootstrap() {
  if (import.meta.env.DEV) {
    const { installDevTestnetWalletIfEnabled } = await import("./lib/devWalletProvider.js");
    await installDevTestnetWalletIfEnabled();
  }
  const rootEl = document.getElementById("root");
  if (!rootEl) {
    throw new Error("未找到 #root 挂载节点");
  }
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void bootstrap();
