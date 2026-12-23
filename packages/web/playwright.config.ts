import { defineConfig, devices } from "@playwright/test";
import { TEST_TRUST } from "./tests/recallKeys";

/**
 * TruthCast Playwright Configuration
 *
 * Covers:
 * - E2E tests for all pages
 * - Visual regression testing
 * - Accessibility testing
 * - Mobile and desktop viewports
 */
export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["html", { open: "never" }], ["list"]],

  // Shared settings
  use: {
    baseURL: "http://localhost:3000",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },

  // Test projects for different browsers/viewports
  projects: [
    // Desktop browsers
    {
      name: "chromium-desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: "firefox-desktop",
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: "webkit-desktop",
      use: {
        ...devices["Desktop Safari"],
        viewport: { width: 1440, height: 900 },
      },
    },

    // Mobile viewports
    {
      name: "mobile-chrome",
      use: { ...devices["Pixel 5"] },
    },
    {
      name: "mobile-safari",
      use: { ...devices["iPhone 13"] },
    },

    // Tablet viewport
    {
      name: "tablet",
      use: {
        ...devices["iPad (gen 7)"],
      },
    },
  ],

  // Run dev server before starting tests
  webServer: {
    command: "npm run dev",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
    env: { NEXT_PUBLIC_RECALL_TRUST: JSON.stringify(TEST_TRUST) },
  },
});
