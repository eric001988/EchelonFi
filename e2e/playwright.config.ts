import { defineConfig } from "@playwright/test";

const webBaseURL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:5280";
const chromeChannel = process.env.E2E_CHROME_CHANNEL || "chrome";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  timeout: 45_000,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: webBaseURL,
    channel: chromeChannel,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        channel: chromeChannel,
      },
    },
  ],
});
