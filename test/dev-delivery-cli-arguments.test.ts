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
        '--consumer',
        '/tmp/app',
        '--allow-production',
        '--confirm',
      ]),
    ).toMatchObject({
      local: false,
      confirm: true,
      allowProduction: true,
      sshHosts: ['node-a', 'node-b'],
      consumers: ['/tmp/app'],
    });
    expect(parseCliArgs(['status', '--help'])).toEqual({ command: 'help' });
  });

  test('a preview goes to consumer checkouts only', () => {
    expect(
      parseCliArgs(['deliver', '--consumer', '/tmp/app', '--preview', '--confirm']),
    ).toMatchObject({ preview: true, local: false, consumers: ['/tmp/app'] });
    expect(parseCliArgs(['deliver', '--consumer', '/tmp/app'])).toMatchObject({
      preview: false,
    });
    for (const args of [
      ['deliver', '--preview'],
      ['deliver', '--local', '--consumer', '/tmp/app', '--preview'],
      ['deliver', '--ssh', 'node-a', '--consumer', '/tmp/app', '--preview'],
      ['restore', '--consumer', '/tmp/app', '--preview'],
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
