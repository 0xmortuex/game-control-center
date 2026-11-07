import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['tests/{engine,main,helper,shared}/**/*.test.ts'], testTimeout: 30000 }
})
