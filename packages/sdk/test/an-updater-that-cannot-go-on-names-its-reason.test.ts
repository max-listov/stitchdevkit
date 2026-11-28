import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { fatalReport } from '../src/consumer-update/fatal-report.ts';

test('the fatal report is the reason and every cause beneath it, on one line', () => {
  const error = new Error('Target updater archive checksum mismatch', {
    cause: new Error('the archive was cut short', { cause: 'ENOSPC' }),
  });
  expect(fatalReport(error)).toBe(
    '✗ Target updater archive checksum mismatch ← the archive was cut short ← ENOSPC',
  );
  expect(fatalReport('a thrown string')).toBe('✗ a thrown string');
});

test('the updater reports an error it does not handle as its reason, not as source', async () => {
  const cli = path.join(import.meta.dir, '../src/update-cli.ts');
  const result = await runProcess(
    [process.execPath, cli, '--no-such-flag'],
    import.meta.dir,
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr.startsWith('✗ Usage: devkit-update')).toBeTrue();
  expect(result.stderr).not.toMatch(/^\s*\d+ \| /m);
});
