import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['shared/src/**/*.test.ts', 'server/test/**/*.unit.test.ts'],
        },
      },
      {
        test: { name: 'component', include: ['frontend/src/**/*.test.tsx'], environment: 'jsdom' },
      },
      {
        test: {
          name: 'integration',
          include: ['server/test/**/*.test.ts'],
          exclude: ['server/test/**/*.unit.test.ts'],
        },
      },
    ],
  },
});
