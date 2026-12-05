import { describe, expect, test } from 'bun:test';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';

describe('host devkit run subcommand', () => {
  test('lists run in devkit --help and prints usage for devkit run --help', async () => {
    let helpOutput = '';
    const helpCode = await runDevkitCli({
      args: ['--help'],
      stdout: (text) => {
        helpOutput += text;
      },
      stderr: () => {},
    });
    expect(helpCode).toBe(0);
    expect(helpOutput).toContain('run');

    let runHelp = '';
    const runHelpCode = await runDevkitCli({
      args: ['run', '--help'],
      stdout: (text) => {
        runHelp += text;
      },
      stderr: () => {},
    });
    expect(runHelpCode).toBe(0);
    expect(runHelp).toContain('Usage: devkit run --label <name>');
  });

  test('delegates arguments verbatim to runNodePlaceCli and returns its exit code', async () => {
    let received: readonly string[] = [];
    const code = await runDevkitCli({
      args: [
        'run',
        '--label',
        'lib-verify',
        '--kind',
        'test',
        '--project',
        'sample-lib',
        '--',
        'bun',
        'test',
      ],
      runPlace: async (args) => {
        received = args;
        return 75;
      },
    });
    expect(code).toBe(75);
    expect(received).toEqual([
      '--label',
      'lib-verify',
      '--kind',
      'test',
      '--project',
      'sample-lib',
      '--',
      'bun',
      'test',
    ]);
  });

  test('negative control: invalid devkit run arguments fail with usage exit code 64', async () => {
    const code = await runDevkitCli({
      args: ['run', '--', 'bun', 'test'],
    });
    expect(code).toBe(64);
  });

  test('parses --memory-mb for devkit-run and rejects invalid or --observe-only combinations', () => {
    const parsed = parseRunArguments([
      '--label',
      'quick-check',
      '--kind',
      'quality',
      '--memory-mb',
      '4096',
      '--',
      'bun',
      'run',
      'check',
    ]);
    expect(parsed.memoryMb).toBe(4096);

    for (const bad of [
      ['--label', 'quick-check', '--kind', 'quality', '--memory-mb', '0', '--', 'true'],
      [
        '--label',
        'quick-check',
        '--kind',
        'quality',
        '--memory-mb',
        '-512',
        '--',
        'true',
      ],
      ['--label', 'quick-check', '--kind', 'quality', '--memory-mb', 'abc', '--', 'true'],
      [
        '--label',
        'quick-check',
        '--kind',
        'quality',
        '--observe-only',
        '--memory-mb',
        '4096',
        '--',
        'true',
      ],
    ]) {
      expect(() => parseRunArguments(bad)).toThrow();
    }
  });
});
