import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { portableUserlandBlock } from '../src/transports/portable-userland.ts';

const LAUNCHER = path.resolve(import.meta.dir, '../src/artifact/release-launcher.sh');
const tempRoot = temporaryRoots();

/**
 * The launcher is the one shipped artifact the TypeScript gates cannot see, and
 * it runs on production with `flock`, `systemd-run` and a computed `rm -rf`.
 *
 * ShellCheck is required rather than skipped when absent: a check that
 * disappears with its tool reports success for an unexamined script, which is
 * the failure mode this gate exists to remove.
 */
async function shellcheck(file: string): Promise<{ exitCode: number; report: string }> {
  try {
    const { exitCode, stdout, stderr } = await runProcess(
      ['shellcheck', '--format=gcc', file],
      process.cwd(),
    );
    return { exitCode, report: `${stdout}${stderr}`.trim() };
  } catch (error) {
    throw new Error(
      `ShellCheck is required to gate ${path.basename(LAUNCHER)} and was not found on PATH. Install it (apt-get install shellcheck / brew install shellcheck) and run the gates again.\n${String(error)}`,
    );
  }
}

describe('release launcher shell contract', () => {
  test('ships a launcher ShellCheck accepts', async () => {
    expect(await shellcheck(LAUNCHER)).toEqual({ exitCode: 0, report: '' });
  });

  /*
   * A linter reports nothing both when the script is clean and when it never
   * looked. Running the same configuration over a known defect separates the
   * two, so a green gate above means the script was examined.
   */
  test('rejects an unquoted expansion in the same configuration', async () => {
    const root = await tempRoot('devkit-launcher-shell-');
    const mutated = path.join(root, 'release-launcher.sh');
    await writeFile(
      mutated,
      (await readFile(LAUNCHER, 'utf8')).replace(
        'rm -rf "$PREPARING_ROOT"',
        'rm -rf $PREPARING_ROOT',
      ),
    );
    const result = await shellcheck(mutated);
    expect(result.exitCode).not.toBe(0);
    expect(result.report).toContain('SC2086');
  });
});

/*
 * Housekeeping after a release hashed release roots for up to 116 s of CPU and
 * overlapped the next project's gates. It runs with idle CPU weight, idle IO
 * class and nice 19, so it only ever takes what nobody else is using.
 *
 * The scheduling block of the shipped launcher is executed against a `systemd-run` that
 * records its arguments and refuses on demand, because the release that reaches it needs a
 * service manager and a whole engine, and what matters here is the decision it takes.
 */
describe('release housekeeping yields the machine', () => {
  /** The scheduling block as the launcher ships it, from its script text to the end of its `if`. */
  async function schedulingBlock(): Promise<string> {
    const launcher = await readFile(LAUNCHER, 'utf8');
    const start = launcher.indexOf('GC_SCRIPT=');
    const failure = launcher.indexOf('Release GC scheduling failed');
    if (start < 0 || failure < start)
      throw new Error('the launcher no longer has the housekeeping scheduling block');
    return launcher.slice(start, launcher.indexOf('\nfi\n', failure) + 4);
  }

  /** Runs the block with a `systemd-run` that refuses what `refuses` names, and returns each call it saw. */
  async function schedule(refuses: 'nothing' | 'the idle start' | 'everything') {
    const root = await tempRoot('devkit-launcher-gc-');
    const calls = path.join(root, 'calls.log');
    await mkdir(path.join(root, 'bin'));
    await writeFile(
      path.join(root, 'bin/systemd-run'),
      [
        '#!/usr/bin/env bash',
        /* One NUL per call: the housekeeping script is an argument, and it spans lines. */
        'printf "%s\\0" "$*" >> "$STUB_CALLS"',
        'case "$STUB_REFUSES" in',
        '  everything) exit 1 ;;',
        '  "the idle start") for argument in "$@"; do [ "$argument" = "--property=CPUWeight=idle" ] && exit 1; done ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );
    await chmod(path.join(root, 'bin/systemd-run'), 0o755);
    const outcome = await runProcess(
      [
        'bash',
        '-c',
        /* The block hands the housekeeping shell the checksum function the launcher defines above it. */
        `set -euo pipefail\n${portableUserlandBlock()}\nSHA=0123456789abcdef0123456789abcdef01234567\nRUNNER_ROOT=/runner\nBUN_BIN=/bin/bun\n${await schedulingBlock()}`,
      ],
      root,
      {
        environment: {
          PATH: `${path.join(root, 'bin')}:${Bun.env.PATH ?? '/usr/bin:/bin'}`,
          STUB_CALLS: calls,
          STUB_REFUSES: refuses,
        },
      },
    );
    const seen = (
      await Bun.file(calls)
        .text()
        .catch(() => '')
    )
      .split('\0')
      .filter(Boolean);
    return { ...outcome, calls: seen };
  }

  const IDLE = [
    '--property=CPUWeight=idle',
    '--property=IOSchedulingClass=idle',
    '--nice=19',
  ];

  test('the GC unit is started idle, and only once when the idle start is accepted', async () => {
    const run = await schedule('nothing');
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(1);
    for (const property of IDLE) expect(run.calls[0]).toContain(property);
    expect(run.calls[0]).toContain('--unit stitchdevkit-release-gc-0123456789ab');
    expect(run.stderr).not.toContain('Release GC scheduling failed');
  });

  test('a systemd that refuses the idle start gets the plain one, without repeating what it refused', async () => {
    const run = await schedule('the idle start');
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(2);
    for (const property of IDLE) {
      expect(run.calls[0]).toContain(property);
      /* The fallback exists for a systemd that refuses these; it must not repeat them. */
      expect(run.calls[1]).not.toContain(property);
    }
    expect(run.calls[1]).toContain('--unit stitchdevkit-release-gc-0123456789ab');
    expect(run.stderr).not.toContain('Release GC scheduling failed');
  });

  test('a systemd that refuses both leaves a durable intent and a message, never a failed release', async () => {
    const run = await schedule('everything');
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(2);
    expect(run.stderr).toContain('Release GC scheduling failed');
  });
});
