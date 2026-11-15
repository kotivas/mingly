import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Integration tests create their own schema, but keep files sequential
    // so a slow database does not cause flaky timeouts.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
