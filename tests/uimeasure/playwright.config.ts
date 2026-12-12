import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  // 这里的脚本是 Playwright 专用（.pw.ts），不能被 vitest 的 *.spec.ts 收集到
  testMatch: "**/*.pw.ts",
  timeout: 180_000,
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4173",
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } }],
});
