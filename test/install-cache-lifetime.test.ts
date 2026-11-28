import { expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();
const Report = z.strictObject({
  pid: z.number().int().positive(),
  caches: z.array(z.string()).length(2),
  ownerRoot: z.string(),
});

test.each([false, true])(
  'per-test cache isolation and file cleanup survive test failure=%s',
  async (fail) => {
    const root = await roots('cache-lifetime-');
    const report = path.join(root, 'report.json');
    const result = await runProcess(
      ['bun', './test/fixtures/install-cache-lifetime.fixture.ts'],
      path.resolve(import.meta.dir, '..'),
      {
        environmentWith: {
          DEVKIT_CACHE_LIFETIME_REPORT: report,
          DEVKIT_CACHE_LIFETIME_FAIL: fail ? '1' : '0',
        },
        timeoutMs: 15_000,
      },
    );
    expect(result.exitCode, result.stderr).toBe(fail ? 1 : 0);
    const observed = Report.parse(await Bun.file(report).json());
    expect(new Set(observed.caches).size).toBe(2);
    await expect(stat(observed.ownerRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.stderr).toMatch(
      /stopped 1 process\(es\) this run left inside bun-test-install-cache-/,
    );
  },
);
