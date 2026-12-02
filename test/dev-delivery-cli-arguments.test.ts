import { describe, expect, test } from 'bun:test';
import { parseCliArgs } from '../scripts/dev-delivery.ts';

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

  test('an unknown option or a flag without its value is refused, not ignored', () => {
    expect(() => parseCliArgs(['deliver', '--confrim'])).toThrow(
      'Unknown option: --confrim',
    );
    expect(() => parseCliArgs(['deliver', '--ssh'])).toThrow('Unknown option: --ssh');
  });
});
