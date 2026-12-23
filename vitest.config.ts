import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30000, env: { SHIPYARD_LANG: 'en', SHIPYARD_TEST_HEADLESS: process.env.SHIPYARD_TEST_HEADLESS ?? '1' } },
});
