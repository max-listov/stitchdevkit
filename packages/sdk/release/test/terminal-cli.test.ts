import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { AppError } from 'stitchkit/contract';
import { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { runTerminalCli } from '../src/terminal/terminal-cli.ts';
import {
  clipTerminalText,
  formatTerminalBytes,
  sanitizeTerminalText,
  terminalCapabilities,
  terminalWidth,
} from '../src/terminal/terminal-presentation.ts';
import { createTerminalProgress } from '../src/terminal/terminal-progress.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const HAN = String.fromCodePoint(0x754c);

describe('human command transport over the public CLI primitives', () => {
  async function invocation(argv: string[]) {
    let calls = 0;
    let out = '';
    let err = '';
    let code = 0;
    const command = defineCliCommand({
      name: 'read',
      description: 'Read one identity.',
      input: z.strictObject({
        target: z.string().min(1),
        fail: z.boolean().default(false),
      }),
      output: z.strictObject({ target: z.string() }),
      handler: ({ input }) => {
        calls += 1;
        if (input.fail)
          throw new AppError('INTERNAL_SERVER_ERROR', {
            message: 'fixture source unavailable',
            status: 500,
          });
        return { target: input.target };
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `Identity · ${sanitizeTerminalText(result.target)}\n`,
    });
    await runTerminalCli({
      name: 'fixture',
      version: '1.0.0',
      defaultCommand: 'read',
      commands: [command],
      argv,
      commandSettings: { read: { positionals: ['target'] } },
      stdout: (value) => {
        out += value;
      },
      stderr: (value) => {
        err += value;
      },
      exit: (value) => {
        code = value;
      },
    });
    return { calls, out, err, code };
  }

  test('an order of fields that is not a list is refused by name', async () => {
    const command = defineCliCommand({
      name: 'read',
      description: 'Read a fixture.',
      input: z.strictObject({ target: z.string() }),
      output: z.strictObject({ target: z.string() }),
      handler: ({ input }) => input,
    });
    await expect(
      runTerminalCli({
        name: 'fixture',
        version: '1.0.0',
        commands: [command],
        commandSettings: { read: { positionals: 'required-first' } },
        argv: ['read', 'app'],
      }),
    ).rejects.toThrow('commandSettings.read.positionals');
  });

  test('human results and framework errors use separate readable streams', async () => {
    expect(await invocation(['read', 'app'])).toEqual({
      calls: 1,
      out: 'Identity · app\n',
      err: '',
      code: 0,
    });
    const failure = await invocation(['read', 'app', '--fail']);
    expect(failure.calls).toBe(1);
    expect(failure.out).toBe('');
    expect(failure.err).toContain('fixture: INTERNAL_SERVER_ERROR:');
    expect(failure.err.trim().startsWith('{')).toBe(false);
    expect(failure.code).toBe(1);
  });

  test('machine transport preserves unsanitized data and schema-valid errors', async () => {
    const target = `app${String.fromCharCode(27)}[31m`;
    const result = await invocation(['read', target, '--json']);
    expect(JSON.parse(result.out)).toEqual({ target });
    const failure = await invocation(['read', 'app', '--fail', '--json']);
    expect(failure.out).toBe('');
    expect(JSON.parse(failure.err).error).toBe('INTERNAL_SERVER_ERROR');
  });
  test('public table views keep their layout while refusing terminal escapes from owner data', async () => {
    const target = 'app\u001b]52;c;payload\u0007\u001b[2Jend';
    const command = defineCliCommand({
      name: 'list',
      description: 'Read fixtures.',
      input: z.strictObject({}),
      output: z.array(z.strictObject({ target: z.string(), pid: z.number() })),
      handler: () => [{ target, pid: 123 }],
    });
    let output = '';
    await runTerminalCli({
      name: 'fixture',
      version: '1.0.0',
      defaultCommand: 'list',
      commands: [command],
      argv: ['list', '--table', 'target,pid'],
      stdout: (value) => {
        output += value;
      },
    });
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('payload');
    expect(output).toContain('append');
    expect(output).toContain('123');
    expect(output.split('\n').length).toBeGreaterThan(2);
  });

  test('help, invalid arguments and validated preview never invoke the owner', async () => {
    for (const argv of [['--help'], ['read', '--help'], ['--version']]) {
      const result = await invocation(argv);
      expect(result.calls).toBe(0);
      expect(result.code).toBe(0);
    }
    const invalid = await invocation(['read', 'app', '--unknown']);
    expect(invalid.calls).toBe(0);
    expect(invalid.code).toBe(2);
    const preview = await invocation(['read', 'app', '--dry-run']);
    expect(preview.calls).toBe(0);
    expect(preview.out).toContain('No action performed.');
    expect(preview.out.trim().startsWith('{')).toBe(false);
    const badPreview = await invocation(['read', '--dry-run']);
    expect(badPreview.calls).toBe(0);
    expect(badPreview.code).toBe(2);
    const nonBooleanFlag = await invocation(['read', 'app', '--fail=maybe']);
    expect(nonBooleanFlag.calls).toBe(0);
    expect(nonBooleanFlag.code).toBe(2);
  });

  test('scanCliInvocation honours -- separator and --help=false instead of treating them as help', async () => {
    expect(await invocation(['read', '--', '--help'])).toEqual({
      calls: 1,
      out: 'Identity · --help\n',
      err: '',
      code: 0,
    });
    expect(await invocation(['read', '--help=false', 'app'])).toEqual({
      calls: 1,
      out: 'Identity · app\n',
      err: '',
      code: 0,
    });
    const brokenBoundary = await invocation(['--dry-run', 'read', 'false']);
    expect(brokenBoundary.calls).toBe(0);
    expect(brokenBoundary.code).toBe(2);
    const malformedGlobal = await invocation(['--dry-run=maybe', 'read', 'app']);
    expect(malformedGlobal.calls).toBe(0);
    expect(malformedGlobal.code).toBe(2);
    expect(malformedGlobal.err).toContain('--dry-run');
    expect(malformedGlobal.err).not.toContain('Unknown command');
  });
});

describe('terminal display boundary', () => {
  test('progress output failure closes presentation and reports cooperative cancellation once', async () => {
    let writes = 0;
    let failures = 0;
    const progress = createTerminalProgress({
      capabilities: { interactive: true, color: true },
      write: () => {
        writes += 1;
        throw new Error('EPIPE');
      },
      onError: () => {
        failures += 1;
      },
    });
    progress.start('Installing');
    // sleeps: lets the progress line render at least once before it completes.
    await Bun.sleep(100);
    progress.complete('Done');
    progress.close();
    expect(writes).toBe(1);
    expect(failures).toBe(1);
  });
  test('plain progress contains stages without terminal control codes', () => {
    let output = '';
    const progress = createTerminalProgress({
      capabilities: { interactive: false, color: false },
      write: (text) => {
        output += text;
      },
    });
    progress.start('Verify');
    progress.complete('Verified');
    progress.close();
    expect(output).toContain('… Verify');
    expect(output).toContain('✓ Verified');
    expect(output).not.toContain(String.fromCharCode(27));
  });
  test('plain modes do not enter an interactive console', () => {
    const tty = { stdinTty: true, stdoutTty: true, term: 'xterm-256color' };
    expect(terminalCapabilities({ ...tty, noColor: '1' }).interactive).toBe(false);
    expect(terminalCapabilities({ ...tty, term: 'dumb' }).interactive).toBe(false);
    expect(terminalCapabilities({ ...tty, stdoutTty: false }).interactive).toBe(false);
  });
  test('a caller that says the terminal has no NO_COLOR is not overruled by the process environment', async () => {
    const module = path.join(import.meta.dir, '../src/terminal/terminal-presentation.ts');
    const probe = `const { terminalCapabilities } = await import(${JSON.stringify(module)});
const tty = { stdinTty: true, stdoutTty: true, term: 'xterm-256color' };
console.log(JSON.stringify([terminalCapabilities({ ...tty, noColor: null }).interactive, terminalCapabilities(tty).interactive]));`;
    const result = await runProcess([process.execPath, '-e', probe], import.meta.dir, {
      environment: { PATH: Bun.env.PATH ?? '', NO_COLOR: '1' },
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([true, false]);
  });
  test('escapes and wide graphemes cannot inject screen controls or overflow a cell budget', () => {
    const esc = String.fromCharCode(27);
    expect(
      sanitizeTerminalText(`safe${esc}]52;c;payload${String.fromCharCode(7)}ok`),
    ).toBe('safeok');
    expect(sanitizeTerminalText(`a${esc}[2Jb\r\nc\u202ed`)).toBe('ab  c d');
    expect(terminalWidth(`${HAN}e\u0301`)).toBe(3);
    expect(clipTerminalText(`${HAN}e\u0301z`, 3)).toBe(`${HAN}e\u0301`);
    const clipped = clipTerminalText(`${esc}[36m${HAN}e\u0301z${esc}[0m`, 3);
    expect(terminalWidth(clipped)).toBe(3);
    expect(clipped.endsWith(`${esc}[0m`)).toBe(true);
    expect(formatTerminalBytes(null)).toBe('—');
    expect(formatTerminalBytes(0)).toBe('0 B');
  });
});
