#!/usr/bin/env bun
const result = Bun.spawnSync(
  [
    'bun',
    'test',
    'tests/versioning.test.ts',
    'tests/release-engineering.test.ts',
    'tests/release-distribution.test.ts',
    'tests/release-integrity.test.ts',
    '--preload',
    './tests/setup.ts',
  ],
  { stdout: 'inherit', stderr: 'inherit' },
)
process.exit(result.exitCode ?? 1)
