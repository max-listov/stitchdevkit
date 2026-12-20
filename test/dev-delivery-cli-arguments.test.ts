import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { parseCliArgs, refusalText } from '../scripts/dev-delivery.ts';
import { runProcess } from './fixtures/run-process.ts';

/*
 * `bun run dev:deliver` mutates a node only with `--confirm`, and a typo must not be read as a
 * flag it is not: the arguments decide what is touched before anything is packed.
 */
describe('the dev delivery command line', () => {
  test('a bare command is a local dry-run and the flags it names are read', () => {
    expect(parseCliArgs(['deliver'])).toMatchObject({
      command: 'deliver',
      local: true,
      confirm: false,
      allowProduction: false,
      sshHosts: [],
      consumers: [],
    });
    expect(
      parseCliArgs([
        'deliver',
        '--ssh',
        'node-a',
        '--ssh',
        'node-b',
        '--allow-production',
        '--confirm',
      ]),
    ).toMatchObject({
      local: false,
      confirm: true,
      allowProduction: true,
      sshHosts: ['node-a', 'node-b'],
      consumers: [],
    });
    expect(parseCliArgs(['status', '--help'])).toEqual({ command: 'help' });
  });

  test('a preview goes to consumer checkouts only, and temporary consumer deliver/restore are refused', () => {
    expect(
      parseCliArgs(['deliver', '--consumer', '/tmp/app', '--preview', '--confirm']),
    ).toMatchObject({ preview: true, local: false, consumers: ['/tmp/app'] });
    for (const args of [
      ['deliver', '--consumer', '/tmp/app'],
      ['deliver', '--local', '--consumer', '/tmp/app'],
      ['deliver', '--ssh', 'node-a', '--consumer', '/tmp/app'],
    ])
      expect(() => parseCliArgs(args)).toThrow('dev-delivery-consumer-preview-required');
    for (const args of [
      ['restore', '--consumer', '/tmp/app'],
      ['restore', '--consumer', '/tmp/app', '--preview'],
      ['restore', '--local', '--consumer', '/tmp/app'],
    ])
      expect(() => parseCliArgs(args)).toThrow('dev-delivery-restore-consumer-removed');
    for (const args of [
      ['deliver', '--preview'],
      ['deliver', '--local', '--consumer', '/tmp/app', '--preview'],
      ['deliver', '--ssh', 'node-a', '--consumer', '/tmp/app', '--preview'],
    ])
      expect(() => parseCliArgs(args)).toThrow('dev-delivery-preview-consumers-only');
  });

  test('an unknown option or a flag without its value is refused, not ignored', () => {
    expect(() => parseCliArgs(['deliver', '--confrim'])).toThrow(
      'Unknown option: --confrim',
    );
    expect(() => parseCliArgs(['deliver', '--ssh'])).toThrow('Unknown option: --ssh');
  });

  test('a refusal is printed as its own line, a defect keeps its stack', async () => {
    const refusal = new Error(
      'Command failed (1): ssh dry-run dev build on node-a\ndev-delivery-production-refused: node profile declares environment=production',
    );
    expect(refusalText(refusal)).toBe(refusal.message);
    expect(
      refusalText(
        new Error('node-update-candidate-package-failed', {
          cause: new Error('error: FileNotFound opening tarball'),
        }),
      ),
    ).toBe('node-update-candidate-package-failed <- error: FileNotFound opening tarball');
    expect(refusalText(new Error('Unknown option: --confrim'))).toBe(
      'Unknown option: --confrim',
    );
    expect(refusalText(new TypeError('undefined is not an object'))).toBeNull();
    expect(refusalText('dev-delivery-production-refused: not an Error')).toBeNull();

    const { exitCode, stderr } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, '../scripts/dev-delivery.ts'),
        'deliver',
        '--confrim',
      ],
      import.meta.dir,
    );
    expect(exitCode).toBe(1);
    expect(stderr.trim()).toBe('Unknown option: --confrim');
  });
});
