import { describe, expect, test } from 'bun:test';
import type { CommandOutcome, CommandSpec } from 'stitchdevkit';
import type { ManagedInstall } from '../src/build/managed-install-contract.ts';
import {
  guardPayloadSpec,
  type PayloadDeps,
  runGuardPayload,
} from '../src/run/workload/guard-payload.ts';
import { guardWorld } from './fixtures/guard-world.ts';

const SETTLED: CommandOutcome = {
  exitCode: 0,
  signal: null,
  descendantsStopped: false,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
};

describe('the payload command carries exactly what the manifest declared', () => {
  test('stdin travels base64 to bytes and an absent stdin stays absent', async () => {
    const { manifest } = await guardWorld();
    const signal = new AbortController().signal;
    expect('stdin' in guardPayloadSpec(manifest, signal)).toBe(false);
    manifest.payload.stdin = Buffer.from([0, 255, 10, 13]).toString('base64');
    expect(guardPayloadSpec(manifest, signal).stdin).toEqual(
      Buffer.from([0, 255, 10, 13]),
    );
    manifest.payload.stdin = '';
    expect(guardPayloadSpec(manifest, signal).stdin?.byteLength).toBe(0);
  });

  test('the kill grace is the stop policy, the group is stopped whole and descendants are left on purpose', async () => {
    const { manifest } = await guardWorld();
    manifest.payload.killGraceMs = 750;
    manifest.payload.timeoutMs = 4_000;
    manifest.payload.cleanupTimeoutMs = 2_500;
    manifest.payload.maxOutputBytes = 4_096;
    const signal = new AbortController().signal;
    const spec = guardPayloadSpec(manifest, signal);
    expect(spec.stop).toEqual({ target: 'group', graceMs: 750 });
    expect(spec.descendants).toMatchObject({ leave: expect.stringContaining('cgroup') });
    expect(spec.timeoutMs).toBe(4_000);
    expect(spec.cleanupTimeoutMs).toBe(2_500);
    expect(spec.signal).toBe(signal);
    expect(spec.output).toMatchObject({ maxBytes: 4_096 });
    expect(JSON.stringify(spec)).not.toContain('killGraceMs');
  });

  test('argv is the executable then its arguments, run in the declared directory', async () => {
    const { manifest } = await guardWorld();
    manifest.payload.executable = '/usr/bin/env';
    manifest.payload.args = ['printf', '%s', 'a b'];
    const spec = guardPayloadSpec(manifest, new AbortController().signal);
    expect(spec.argv).toEqual(['/usr/bin/env', 'printf', '%s', 'a b']);
    expect(spec.cwd).toBe(manifest.payload.cwd);
  });

  test('declared-only environment is exactly the declaration; ambient adds it to the process environment', async () => {
    const { manifest } = await guardWorld();
    manifest.payload.env = { GUARD_CASE: 'declared' };
    const signal = new AbortController().signal;
    expect(guardPayloadSpec(manifest, signal).environment).toEqual({
      declared: { GUARD_CASE: 'declared' },
    });
    manifest.payload.envPolicy = 'ambient';
    const ambient = guardPayloadSpec(manifest, signal).environment;
    if (typeof ambient === 'string')
      throw new Error('test-ambient-environment-is-declared');
    expect(ambient.declared.GUARD_CASE).toBe('declared');
    expect(ambient.declared.PATH).toBe(Bun.env.PATH);

    const syntheticAmbient = {
      PATH: '/usr/bin',
      KEEP_ME: 'kept',
      BUN_INSPECT: '1',
      BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale.sock',
      BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
      BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
    };
    const stripped = guardPayloadSpec(manifest, signal, syntheticAmbient).environment;
    if (typeof stripped === 'string') throw new Error('expected declared environment');
    expect(stripped.declared.KEEP_ME).toBe('kept');
    expect(stripped.declared.BUN_INSPECT).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_CONNECT_TO).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_NOTIFY).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_PRELOAD).toBeUndefined();

    manifest.payload.env = {
      GUARD_CASE: 'declared',
      BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9229/explicit',
    };
    const overridden = guardPayloadSpec(manifest, signal, syntheticAmbient).environment;
    if (typeof overridden === 'string') throw new Error('expected declared environment');
    expect(overridden.declared.BUN_INSPECT_CONNECT_TO).toBe(
      'ws://127.0.0.1:9229/explicit',
    );
    expect(overridden.declared.BUN_INSPECT).toBeUndefined();
  });
});

/** Fakes that record what the guard started, in order. */
function recorder(failInstall = false): {
  deps: PayloadDeps;
  calls: string[];
  specs: CommandSpec[];
} {
  const calls: string[] = [];
  const specs: CommandSpec[] = [];
  return {
    calls,
    specs,
    deps: {
      normalizePriority: async () => {},
      install: async () => {
        calls.push('install');
        if (failInstall) throw new Error('managed-install-failed');
      },
      command: async (spec) => {
        calls.push('command');
        specs.push(spec);
        return SETTLED;
      },
    },
  };
}

describe('the frozen install runs before the payload and only when declared', () => {
  test('a manifest without an install starts the command alone', async () => {
    const { manifest } = await guardWorld();
    const run = recorder();
    const outcome = await runGuardPayload(
      manifest,
      new AbortController().signal,
      run.deps,
    );
    expect(run.calls).toEqual(['command']);
    expect(outcome).toBe(SETTLED);
  });

  test('a declared install runs first, with the payload budget and environment', async () => {
    const { manifest, scratchRoot } = await guardWorld();
    const install: ManagedInstall = { boundaries: [`${scratchRoot}/workspace`] };
    manifest.install = install;
    manifest.installCacheRoot = `${scratchRoot}/cache`;
    manifest.payload.env = { ONLY: 'here' };
    const installs: unknown[] = [];
    const run = recorder();
    const signal = new AbortController().signal;
    await runGuardPayload(manifest, signal, {
      ...run.deps,
      install: async (input) => {
        installs.push(input);
        run.calls.push('install');
      },
    });
    expect(run.calls).toEqual(['install', 'command']);
    expect(installs).toEqual([
      {
        scratchRoot,
        install,
        cacheRoot: `${scratchRoot}/cache`,
        signal,
        env: { ONLY: 'here' },
        envPolicy: 'declared-only',
        timeoutMs: manifest.payload.timeoutMs,
        maxOutputBytes: manifest.payload.maxOutputBytes,
      },
    ]);
  });

  test('a failed install means the payload never starts', async () => {
    const { manifest, scratchRoot } = await guardWorld();
    manifest.install = { boundaries: [`${scratchRoot}/workspace`] };
    const run = recorder(true);
    await expect(
      runGuardPayload(manifest, new AbortController().signal, run.deps),
    ).rejects.toThrow('managed-install-failed');
    expect(run.calls).toEqual(['install']);
  });

  test('priority is verified before both install and payload; refusal starts neither', async () => {
    const { manifest, scratchRoot } = await guardWorld({ oomScoreAdjust: 500 });
    manifest.install = { boundaries: [`${scratchRoot}/workspace`] };
    const run = recorder();
    await runGuardPayload(manifest, new AbortController().signal, {
      ...run.deps,
      normalizePriority: async (score) => {
        expect(score).toBe(500);
        run.calls.push('priority');
      },
    });
    expect(run.calls).toEqual(['priority', 'install', 'command']);
    run.calls.length = 0;
    await expect(
      runGuardPayload(manifest, new AbortController().signal, {
        ...run.deps,
        normalizePriority: async () => {
          throw new Error('run-workload-oom-priority-unavailable');
        },
      }),
    ).rejects.toThrow('run-workload-oom-priority-unavailable');
    expect(run.calls).toEqual([]);
  });
});
