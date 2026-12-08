import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Route files import lib modules through the "@/" alias from tsconfig.json. Tests need the same mapping.
const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: { alias: [{ find: /^@\//, replacement: `${root}/` }] },
  // The integration suites share one test database and truncate it, so their files run one after another.
  test: { fileParallelism: false },
});
