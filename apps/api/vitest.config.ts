import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/helpers/globalSetup.ts'],
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },   // one shared test database → run files one after another
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
})
