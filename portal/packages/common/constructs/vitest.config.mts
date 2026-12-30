import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/packages/common/constructs',
  test: {
    globalSetup: ['./tests/global-setup.ts'],
    passWithNoTests: true,
    name: '@portal/common-constructs',
    watch: false,
    globals: true,
    environment: 'jsdom',
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    reporters: ['default'],
    coverage: {
      reportsDirectory:
        '../../../dist/packages/common/constructs/test-output/vitest/coverage',
      provider: 'v8' as const,
    },
  },
}));
