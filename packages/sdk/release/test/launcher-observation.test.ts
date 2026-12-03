import { beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import {
  LauncherEvidenceSchema,
  type LauncherObservation,
} from '../src/artifact/launcher-evidence.ts';
import {
  readLauncherJson,
  writeLauncherEvidence,
} from '../src/artifact/launcher-evidence-storage.ts';
import {
  acceptLauncher,
  observeLauncher,
  runGuardedLauncher,
} from '../src/artifact/launcher-guardian.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readRuntimeOutputs } from '../src/runtime/artifact.ts';
import {
  LauncherObservationError,
  observeDirectReleaseInvocation,
  readRemoteLauncher,
} from '../src/transports/launcher-observation.ts';
import { acceptedLauncher } from './fixtures/accepted-launcher.ts';
import {
  addLauncherGuardian,
  writeLauncherArtifact,
} from './fixtures/launcher-artifact.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

const sha = 'a'.repeat(40);
const tempRoot = temporaryRoots({ lifetime: 'file' });
let compiledRoot = '';
beforeAll(async () => {
  compiledRoot = await tempRoot('launcher-bundle-');
  await addLauncherGuardian(compiledRoot, path.join(compiledRoot, 'runtime'));
});

/** An artifact with the compiled guardian and a launcher of `sha` accepted in it. */
const fixture = () => acceptedLauncher(tempRoot, compiledRoot, sha);

async function engine(
  f: Awaited<ReturnType<typeof fixture>>,
  input: {
    id?: string;
    sha?: string;
    status?: 'running' | 'verified' | 'failed';
    failureDetail?: string;
  } = {},
) {
  const id = input.id ?? f.id;
  const target = input.sha ?? sha;
  const attemptId = randomUUID();
  const status = input.status ?? 'verified';
  const now = new Date().toISOString();
  const attempt = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    attemptId,
    invocationId: id,
    sha: target,
    command: 'auto',
    previousSha: null,
    currentSha: null,
    status,
    stage: 'verify',
    startedAt: now,
    finishedAt: status === 'running' ? null : now,
    failureCount: status === 'failed' ? 1 : 0,
    failureKind: null,
    ...(input.failureDetail ? { failureDetail: input.failureDetail } : {}),
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
  });
  const stem = `${target}-${attemptId}`;
  await mkdir(path.join(f.runtime, 'state/runtime/attempts'), { recursive: true });
  await mkdir(path.join(f.runtime, 'state/runtime/invocations'), { recursive: true });
  await writeFile(
    path.join(f.runtime, 'state/runtime/attempts', `${stem}.json`),
    JSON.stringify(attempt),
  );
  await writeFile(
    path.join(f.runtime, 'state/runtime/invocations', `${f.id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      invocationId: id,
      sha: target,
      attemptId,
      attemptFile: `${stem}.json`,
      logFile: `${stem}.log.jsonl`,
      startedAt: now,
      updatedAt: now,
    }),
  );
}

async function terminal(
  f: Awaited<ReturnType<typeof fixture>>,
  exitCode = 0,
): Promise<LauncherObservation> {
  const evidence = LauncherEvidenceSchema.parse(
    await readLauncherJson(path.join(f.root, 'evidence.json')),
  );
  await writeLauncherEvidence(f.root, {
    ...evidence,
    state: 'terminal',
    phase: 'finalization',
    exitCode,
  });
  return observeLauncher(f.root, f.id, sha);
}

describe('durable launcher evidence before engine admission', () => {
  test('acceptance is not engine admission, and a duplicate cannot overwrite it', async () => {
    const f = await fixture();
    const accepted = await observeLauncher(f.root, f.id, sha);
    expect(accepted.launcher.state).toBe('accepted');
    expect(accepted.engine).toBeNull();
    await expect(acceptLauncher(f.artifact, f.id, sha)).rejects.toThrow();
    /* The same evidence, read again: only the moment of the reading, on the node's clock, moves. */
    const again = await observeLauncher(f.root, f.id, sha);
    const { observedAt: _read, ...evidence } = again;
    const { observedAt: _first, ...first } = accepted;
    expect(evidence).toEqual(first);
    expect(Date.parse(again.observedAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(accepted.observedAt ?? ''),
    );
    await expect(observeLauncher(f.root, randomUUID(), sha)).rejects.toThrow(
      'correlation',
    );
    await expect(observeLauncher(f.root, f.id, 'b'.repeat(40))).rejects.toThrow(
      'correlation',
    );
  });

  test('missing executable is terminal, diagnostics are bounded, and artifacts can disappear', async () => {
    const f = await fixture();
    await expect(
      runGuardedLauncher(f.root, f.id, sha, [path.join(f.runtime, 'absent')]),
    ).rejects.toThrow();
    await rm(f.artifact, { recursive: true });
    const observed = await observeLauncher(f.root, f.id, sha);
    expect(observed).toMatchObject({
      engine: null,
      launcher: { state: 'terminal', exitCode: 127 },
    });
    expect((await stat(path.join(f.root, 'evidence.json'))).size).toBeLessThan(2048);
    await expect(runGuardedLauncher(f.root, f.id, sha, ['/bin/true'])).rejects.toThrow();
  });

  test('duplicate concurrent starts have exactly one execution owner', async () => {
    const f = await fixture();
    const outcomes = await Promise.allSettled([
      runGuardedLauncher(f.root, f.id, sha, ['/bin/true']),
      runGuardedLauncher(f.root, f.id, sha, ['/bin/true']),
    ]);
    expect(outcomes.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((entry) => entry.status === 'rejected')).toHaveLength(1);
  });

  test('stderr is streamed into a fingerprint, never copied into emitted diagnostics', async () => {
    const f = await fixture();
    const secret = 'fixture-private-token-must-not-escape';
    const code = await runGuardedLauncher(f.root, f.id, sha, [
      process.execPath,
      '-e',
      `process.stderr.write(${JSON.stringify(secret)}.repeat(100_000)); process.exitCode = 23;`,
    ]);
    expect(code).toBe(23);
    const evidence = await observeLauncher(f.root, f.id, sha);
    expect(evidence.launcher.stderrBytes).toBe(secret.length * 100_000);
    expect(evidence.launcher.stderrSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.launcher.stderrComplete).toBe(true);
    const tail = await stat(path.join(f.root, 'stderr-tail.log'));
    expect(tail.size).toBe(16_384);
    expect(tail.mode & 0o777).toBe(0o600);
    expect(JSON.stringify(evidence)).not.toContain(secret);
    expect(
      new LauncherObservationError('launcher-failed', evidence).message,
    ).not.toContain(secret);
  });

  test('a killed guardian before pointer creation is lost, not still queued', async () => {
    const f = await fixture();
    const child = spawnUnderTest(
      [
        process.execPath,
        path.join(f.root, 'observer.js'),
        'run',
        f.id,
        sha,
        '/bin/sleep',
        '3',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    await untilRead(
      () => observeLauncher(f.root, f.id, sha),
      (value) => value.launcher.state === 'launcher-starting' && value.alive,
    );
    child.kill('SIGKILL');
    await child.exited;
    await stopProcessGroup(child);
    const evidence = await observeLauncher(f.root, f.id, sha);
    expect(evidence.alive).toBe(false);
    expect(evidence.engine).toBeNull();
    await expect(
      observeDirectReleaseInvocation({
        ...f,
        invocationId: f.id,
        sha,
        read: async () => evidence,
      }),
    ).rejects.toThrow('launcher-lost');
  });

  test.each(['id', 'sha'])('rejects a pointer with another %s', async (mismatch) => {
    const f = await fixture();
    await engine(f, mismatch === 'id' ? { id: randomUUID() } : { sha: 'b'.repeat(40) });
    await expect(observeLauncher(f.root, f.id, sha)).rejects.toThrow(
      'pointer-correlation',
    );
  });

  test('a failed engine names its refusal in the operator summary', async () => {
    const f = await fixture();
    await engine(f, {
      status: 'failed',
      failureDetail: 'Historical runtime generation is unproven',
    });
    const evidence = await terminal(f, 1);
    expect(evidence.engine?.failureDetail).toContain(
      'Historical runtime generation is unproven',
    );
    expect(new LauncherObservationError('engine-failed', evidence).message).toContain(
      'reason: Historical runtime generation is unproven',
    );
  });

  /*
   * A run the engine refused before it admitted it has no attempt of its own: the operator used to
   * read `launcher-failed at stage not admitted; no command ran` and nothing else. The coded refusal
   * the runner left is a line of its own before the verdict, and the reason of the summary.
   */
  test('a refusal before admission is a line of its own and the reason of the summary', async () => {
    const f = await fixture();
    const accepted = await observeLauncher(f.root, f.id, sha);
    const detail =
      'node-observation-journal-regressed: this node read the release journal of app/primary/production through v1-00000000000000000008, and /srv/app holds one only through v1-00000000000000000007: the root was removed, or removed and made again. Seal the loss on the node, then release again: observation-journal-reseal --project app --deployment primary --environment production';
    const refused: LauncherObservation = {
      ...accepted,
      launcher: {
        ...accepted.launcher,
        state: 'terminal',
        phase: 'engine',
        exitCode: 1,
        refusal: {
          schema: 'release-launcher-refusal/v1',
          code: 'node-observation-journal-regressed',
          detail,
        },
      },
    };
    const lines: string[] = [];
    const failure = await observeDirectReleaseInvocation({
      ...f,
      invocationId: f.id,
      sha,
      read: async () => refused,
      report: (line) => lines.push(line),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LauncherObservationError);
    if (!(failure instanceof LauncherObservationError)) throw new Error('refused');
    expect(failure.message).toContain(`engine=not-admitted; reason: ${detail}`);
    expect(lines).toEqual([
      `✗ release: refused before admission: ${detail}`,
      '✗ release launcher-failed at stage not admitted; no command ran',
    ]);
  });

  test('an admitted engine hands over its stage log from the cursor the operator sent', async () => {
    const f = await fixture();
    expect((await observeLauncher(f.root, f.id, sha)).progress).toBeNull();
    await engine(f, { status: 'running' });
    const pointer = JSON.parse(
      await readFile(
        path.join(f.runtime, 'state/runtime/invocations', `${f.id}.json`),
        'utf8',
      ),
    );
    const line = (type: string, text: string) =>
      `${JSON.stringify({ timestamp: new Date().toISOString(), type, stage: 'prepare', text, hidden: false, stream: 'engine', fragment: false })}\n`;
    const first = line('stage-start', 'Prepare candidate');
    await writeFile(
      path.join(f.runtime, 'state/runtime/attempts', pointer.logFile),
      first + line('command-start', 'bun run build'),
    );
    const all = await observeLauncher(f.root, f.id, sha);
    expect(all.progress?.events.map((event) => event.text)).toEqual([
      'Prepare candidate',
      'bun run build',
    ]);
    const after = await observeLauncher(
      f.root,
      f.id,
      sha,
      undefined,
      Buffer.byteLength(first),
    );
    expect(after.progress?.events.map((event) => event.text)).toEqual(['bun run build']);
    expect(after.progress?.cursor).toBe(all.progress?.cursor);
  });

  test('a verified engine remains verified when launcher finalization fails', async () => {
    const f = await fixture();
    await engine(f);
    const evidence = await terminal(f, 9);
    try {
      await observeDirectReleaseInvocation({
        ...f,
        invocationId: f.id,
        sha,
        read: async () => evidence,
      });
      throw new Error('expected finalization failure');
    } catch (error) {
      expect(error).toBeInstanceOf(LauncherObservationError);
      if (!(error instanceof LauncherObservationError)) throw error;
      expect(error.reason).toBe('finalization-failed');
      expect(error.evidence?.engine?.state).toBe('verified');
    }
    expect((await observeLauncher(f.root, f.id, sha)).engine?.state).toBe('verified');
  });

  test('terminal publication between the state read and liveness probe is not launcher loss', async () => {
    const f = await fixture();
    const accepted = LauncherEvidenceSchema.parse(
      await readLauncherJson(path.join(f.root, 'evidence.json')),
    );
    await writeLauncherEvidence(f.root, {
      ...accepted,
      state: 'launcher-starting',
      phase: 'engine',
      pid: 123,
      processIdentity: 'fixture-birth',
    });
    await engine(f, { status: 'running' });
    const observed = await observeLauncher(f.root, f.id, sha, async () => {
      await engine(f, { status: 'verified' });
      await writeLauncherEvidence(f.root, {
        ...accepted,
        state: 'terminal',
        phase: 'finalization',
        exitCode: 0,
      });
      return null;
    });
    expect(observed.launcher.state).toBe('terminal');
    expect(observed.engine?.state).toBe('verified');
    expect(
      await observeDirectReleaseInvocation({
        ...f,
        invocationId: f.id,
        sha,
        read: async () => observed,
      }),
    ).toEqual(observed);
  });

  test('queued lock acquisition and SSH reconnect converge without redispatch', async () => {
    const f = await fixture();
    const accepted = await observeLauncher(f.root, f.id, sha);
    await engine(f);
    const completed = await terminal(f);
    const queued: LauncherObservation = {
      ...accepted,
      alive: true,
      launcher: { ...accepted.launcher, state: 'launcher-starting', phase: 'lock-wait' },
    };
    const admitted: LauncherObservation = {
      ...queued,
      engine: { state: 'running', stage: 'prepare' },
    };
    const observations = [accepted, queued, null, null, queued, admitted, completed];
    let now = 0;
    let reads = 0;
    const result = await observeDirectReleaseInvocation({
      ...f,
      invocationId: f.id,
      sha,
      read: async () => observations[reads++] ?? null,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result).toEqual(completed);
    expect(reads).toBe(7);
    /* Six waits between seven reads, each twice the last up to the second: 100+200+400+800+1000+1000. */
    expect(now).toBe(3500);
    // Another observer recovers the same result after the first has gone away.
    expect(
      await observeDirectReleaseInvocation({
        ...f,
        invocationId: f.id,
        sha,
        read: async () => completed,
      }),
    ).toEqual(completed);
  });

  test.each(['unavailable', 'accepted', 'queued'])(
    'bounds %s without inventing a terminal execution',
    async (state) => {
      const f = await fixture();
      const accepted = await observeLauncher(f.root, f.id, sha);
      let now = 0;
      const evidence: LauncherObservation | null =
        state === 'unavailable'
          ? null
          : state === 'accepted'
            ? accepted
            : {
                ...accepted,
                alive: true,
                launcher: {
                  ...accepted.launcher,
                  state: 'launcher-starting',
                  phase: 'lock-wait',
                },
              };
      await expect(
        observeDirectReleaseInvocation({
          ...f,
          invocationId: f.id,
          sha,
          observationTimeoutMs: 40_000,
          read: async () => evidence,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        }),
      ).rejects.toThrow('observation-unavailable');
      /* The bound is kept: refused at the first read at or after it, never before and never a second later. */
      if (state === 'queued') expect(now).toBe(40_000);
      else {
        expect(now).toBeGreaterThanOrEqual(30_000);
        expect(now).toBeLessThan(31_000);
      }
      expect((await observeLauncher(f.root, f.id, sha)).launcher.state).toBe('accepted');
    },
  );

  test('an answer caught mid-write is read again, not taken for a lost launcher', async () => {
    const f = await fixture();
    await engine(f);
    await terminal(f);
    const completed = await observeLauncher(f.root, f.id, sha);
    let reads = 0;
    const result = await observeDirectReleaseInvocation({
      ...f,
      invocationId: f.id,
      sha,
      read: async () => {
        reads += 1;
        if (reads === 1) throw new SyntaxError('JSON Parse error: Unexpected EOF');
        return completed;
      },
      sleep: async () => {},
    });
    expect(result).toEqual(completed);
    expect(reads).toBe(2);
  });

  test('remote reader runs the retained helper without loading the application runner', async () => {
    const f = await fixture();
    await engine(f);
    await terminal(f);
    await rm(f.artifact, { recursive: true });
    const ssh = path.join(f.runtime, 'ssh');
    await writeFile(ssh, openSshStandIn('exec /bin/bash -c "$2"'));
    await chmod(ssh, 0o755);
    const result = await readRemoteLauncher({
      config: f.config,
      invocationId: f.id,
      sha,
      ssh,
      timeoutMs: 5000,
    });
    expect(result?.engine?.state).toBe('verified');
    expect(result?.launcher.exitCode).toBe(0);

    const marker = path.join(f.runtime, 'unverified-observer-executed');
    const read = () =>
      readRemoteLauncher({
        config: f.config,
        invocationId: f.id,
        sha,
        ssh,
        timeoutMs: 5000,
      });
    const observer = path.join(f.root, 'observer.js');
    const original = await readFile(observer);
    await writeFile(
      observer,
      `await Bun.write(${JSON.stringify(marker)}, 'executed');\n${original.toString()}`,
    );
    expect(await read()).toBeNull();
    expect(await stat(marker).catch(() => null)).toBeNull();
    await writeFile(observer, original);
    const nativeFiles = (await readRuntimeOutputs(f.root)).filter((row) =>
      row.file.endsWith('.node'),
    );
    expect(nativeFiles).toHaveLength(2);
    for (const row of nativeFiles) {
      const file = path.join(f.root, row.file);
      const bytes = await readFile(file);
      await writeFile(file, 'corrupt');
      expect(await read()).toBeNull();
      await rm(file);
      expect(await read()).toBeNull();
      await writeFile(file, bytes);
    }
    expect((await read())?.engine?.state).toBe('verified');
  });

  test.each(['oversized', 'timeout'])(
    'remote reader bounds %s and closes its child',
    async (mode) => {
      const f = await fixture();
      const ssh = path.join(f.runtime, 'ssh');
      await writeFile(
        ssh,
        `#!/usr/bin/env bun\n${mode === 'oversized' ? "process.stdout.write('x'.repeat(32769));" : ''}\nsetInterval(() => {}, 1000);\n`,
      );
      await chmod(ssh, 0o755);
      const result = readRemoteLauncher({
        config: f.config,
        invocationId: f.id,
        sha,
        ssh,
        timeoutMs: 500,
      });
      if (mode === 'oversized')
        await expect(result).rejects.toThrow('launcher-observation-oversized');
      else expect(await result).toBeNull();
    },
  );

  test('real shell profile failure is terminal before lock-file and removes only staging', async () => {
    // Reuse the launcher's explicitly approved absolute scratch boundary.
    const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
    const runtime = await tempRoot('launcher-profile-runtime-');
    const id = randomUUID();
    await writeLauncherArtifact(
      artifact,
      runtime,
      sha,
      'throw new Error("fixture-secret-profile-value");',
    );
    const root = await acceptLauncher(artifact, id, sha);
    const code = await runGuardedLauncher(root, id, sha, [
      '/bin/bash',
      path.join(artifact, 'release-launcher.sh'),
      '--detached',
      '--sha',
      sha,
      '--invocation-id',
      id,
      '--plan-file',
      path.join(artifact, 'release-plan.json'),
      '--source-bundle',
      path.join(artifact, 'source.bundle'),
    ]);
    expect(code).toBe(1);
    expect(await stat(artifact).catch(() => null)).toBeNull();
    const result = await observeLauncher(root, id, sha);
    expect(result.launcher).toMatchObject({
      state: 'terminal',
      phase: 'lock-file',
      exitCode: 1,
    });
    expect(result.engine).toBeNull();
    expect(JSON.stringify(result)).not.toContain('fixture-secret-profile-value');
    expect(await readFile(path.join(root, 'evidence.json'), 'utf8')).toContain(
      `lla1_${id}`,
    );
  });

  test('real flock timeout is terminal at lock-wait, not an absent-pointer loop', async () => {
    const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
    const runtime = await tempRoot('launcher-lock-runtime-');
    const id = randomUUID();
    const lock = path.join(runtime, 'release.lock');
    await writeLauncherArtifact(
      artifact,
      runtime,
      sha,
      `if (Bun.argv[2] === 'lock-file') console.log(${JSON.stringify(lock)});\n` +
        "else if (Bun.argv[2] === 'lock-wait-seconds') console.log('1');\n" +
        `else if (Bun.argv[2] === 'launcher-settings') console.log(${JSON.stringify(`${lock}\n1\n${runtime}`)});\n` +
        "else throw new Error('engine must not start');\n",
    );
    const root = await acceptLauncher(artifact, id, sha);
    const holder = spawnUnderTest(
      [
        'flock',
        '-x',
        lock,
        process.execPath,
        '-e',
        "process.stdout.write('locked'); await Bun.sleep(5000);",
      ],
      { stdout: 'pipe', stderr: 'ignore' },
    );
    try {
      const reader = holder.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('locked');
      reader.releaseLock();
      const execution = runGuardedLauncher(root, id, sha, [
        '/bin/bash',
        path.join(artifact, 'release-launcher.sh'),
        '--detached',
        '--sha',
        sha,
        '--invocation-id',
        id,
        '--plan-file',
        path.join(artifact, 'release-plan.json'),
        '--source-bundle',
        path.join(artifact, 'source.bundle'),
      ]);
      const queued = await untilRead(
        () => observeLauncher(root, id, sha),
        (value) => value.launcher.phase === 'lock-wait',
      );
      expect(queued.alive).toBe(true);
      expect(queued.engine).toBeNull();
      expect(await execution).toBe(1);
      expect((await observeLauncher(root, id, sha)).launcher).toMatchObject({
        state: 'terminal',
        phase: 'lock-wait',
        exitCode: 1,
      });
    } finally {
      await stopProcessGroup(holder);
      await holder.exited;
    }
  });

  testRequiring(missingFrom(needs.linux(), needs.root()))(
    'native systemd --collect failure survives removal of both unit and artifact',
    async () => {
      const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
      const runtime = await tempRoot('launcher-native-runtime-');
      const id = randomUUID();
      await writeLauncherArtifact(
        artifact,
        runtime,
        sha,
        'throw new Error("fixture-private-profile-value");',
      );
      const { exitCode: code, stderr } = await runProcess(
        [
          '/bin/bash',
          path.join(artifact, 'release-launcher.sh'),
          '--detach',
          '--sha',
          sha,
          '--invocation-id',
          id,
          '--plan-file',
          path.join(artifact, 'release-plan.json'),
          '--source-bundle',
          path.join(artifact, 'source.bundle'),
        ],
        process.cwd(),
        { leaves: 'the detached release run outlives the launcher' },
      );
      expect(stderr).not.toContain('fixture-private-profile-value');
      expect(code).toBe(0);
      const root = path.join(runtime, 'state/runtime/launchers', id);
      const evidence = await untilRead(
        () => observeLauncher(root, id, sha),
        (value) => value.launcher.state === 'terminal',
      );
      expect(evidence.launcher).toMatchObject({ phase: 'lock-file', exitCode: 1 });
      expect(evidence.engine).toBeNull();
      expect(await stat(artifact).catch(() => null)).toBeNull();
      await untilRead(
        async () => {
          const { exitCode: exit, stdout: out } = await runProcess(
            [
              'systemctl',
              'show',
              `stitchdevkit-release-${id}.service`,
              '-p',
              'LoadState',
              '--value',
            ],
            process.cwd(),
          );
          return { exit, out };
        },
        (value) => value.out === 'not-found',
      );
      expect((await observeLauncher(root, id, sha)).launcher).toEqual(evidence.launcher);
    },
  );
});
