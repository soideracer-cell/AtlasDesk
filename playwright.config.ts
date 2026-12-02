import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  use: {
    browserName: 'chromium',
    channel: process.env.ATLASDESK_E2E_CHANNEL,
    trace: 'retain-on-failure',
    viewport: { width: 1100, height: 760 },
  },
});
