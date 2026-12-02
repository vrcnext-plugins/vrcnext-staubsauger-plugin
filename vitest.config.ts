import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Sources use `.js` specifiers so the bridge's bundler resolves them; Vite maps them back.
    include: ['src/**/*.test.ts'],
    // Shared fixture, named like a test so the bridge never scans or bundles it; it has no tests.
    exclude: ['src/fixture.test.ts'],
    environment: 'node',
  },
});
