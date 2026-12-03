import { describe, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { observeDirectReleaseInvocation } from '../src/transports/launcher-observation.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

async function fixture(input: { failGate?: boolean } = {}) {
  const created = await createLoopbackDeployFixture(input);
  return created;
}

describe('deploy transport against a loopback host', () => {
  /*
   * One test on purpose: each phase releases a real host through the real
   * launcher, and the phases share the reasoning about what a release leaves
   * behind. Splitting them would triple the setup for no extra evidence.
   */
  test('carries one exact release from publish to receipt', async () => {
    const direct = await fixture();
    const orchestration: never[] = [];
    const result = await executeDeployTransport({
      config: direct.config,
      sha: direct.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'direct',
      startedAt: new Date(),
      orchestration,
      executables: direct.executables,
    });

    expect(result).toMatchObject({
      command: 'deploy',
      status: 'succeeded',
      sha: direct.sha,
      transport: 'direct',
      runId: `direct-${direct.sha}`,
    });
    /*
     * The stage list is the transport's own account of where the time went. A
     * run that reports fewer spans than it performed is how a slow release
     * becomes unattributable, so the identities are asserted, not the shape.
     */
    expect(result.orchestration.map((entry) => entry.id)).toEqual([
      'publish',
      'artifact',
      'transport',
      'evidence-read',
    ]);
    for (const entry of result.orchestration) {
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(result.stages.map((stage) => stage.id)).toContain('activate');
    expect(result.stages.map((stage) => stage.id)).toContain('verify');
    expect(result.freshVerification?.sha).toBe(direct.sha);
    expect(result.reportPaths).toHaveLength(2);

    /* The host really moved: the receipt and the installed runner are its own. */
    const receipt = await readFile(
      path.join(direct.runtimeRoot, 'state/runtime/receipts', `${direct.sha}.json`),
      'utf8',
    );
    expect(JSON.parse(receipt).sha).toBe(direct.sha);
    expect(await readdir(path.join(direct.runtimeRoot, 'state/runtime/runners'))).toEqual(
      [direct.sha],
    );
  }, 300_000);

  test('returns the exact terminal failure from a detached invocation', async () => {
    const failed = await fixture({ failGate: true });
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
      lines.push(data.join(' '));
    });
    await expect(
      executeDeployTransport({
        config: failed.config,
        sha: failed.sha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration: [],
        executables: failed.executables,
      }),
    ).rejects.toThrow('engine-failed at prepare');
    log.mockRestore();
    expect(lines.some((line) => line.startsWith('→ stage prepare: '))).toBe(true);
    /* The verdict is the last line of the node's account; the transport's own line follows it. */
    expect(lines.findLast((line) => line.startsWith('✗ release '))).toMatch(
      /^✗ release engine-failed at stage prepare; last command exit [1-9]\d*: /,
    );
  }, 300_000);

  test('lost dispatch acknowledgement does not delete the running artifact and observation can resume', async () => {
    const direct = await fixture();
    const interruptedSsh = path.join(direct.root, 'ssh-disconnect');
    await writeFile(
      interruptedSsh,
      `#!/bin/bash\n${JSON.stringify(direct.executables.ssh)} "$@"\nresult=$?\ncase "\${!#}" in *--detach*) exit 255;; esac\nexit "$result"\n`,
    );
    await chmod(interruptedSsh, 0o755);
    await expect(
      executeDeployTransport({
        config: direct.config,
        sha: direct.sha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration: [],
        executables: { ...direct.executables, ssh: interruptedSsh },
      }),
    ).rejects.toThrow();
    const ids = await readdir(path.join(direct.runtimeRoot, 'state/runtime/launchers'));
    expect(ids).toHaveLength(1);
    const invocationId = ids[0];
    if (!invocationId) throw new Error('accepted launcher evidence missing');
    const progress: string[] = [];
    const resumed = await observeDirectReleaseInvocation({
      config: direct.config,
      sha: direct.sha,
      invocationId,
      ssh: direct.executables.ssh,
      observationTimeoutMs: 60_000,
      pollIntervalMs: 100,
      report: (line) => progress.push(line),
    });
    expect(resumed.engine?.state).toBe('verified');
    /* A resumed watch replays the attempt from the start: every stage once, in order, then the verdict. */
    const stages = progress
      .filter((line) => line.startsWith('→ stage '))
      .map((line) => line.split(':')[0]?.slice('→ stage '.length));
    expect(new Set(stages).size).toBe(stages.length);
    expect(stages).toContain('prepare');
    expect(stages.indexOf('prepare')).toBeLessThan(stages.indexOf('activate'));
    expect(stages.indexOf('activate')).toBeLessThan(stages.indexOf('verify'));
    expect(progress.some((line) => / exit 0 in \d+\.\ds: /.test(line))).toBe(true);
    expect(progress.at(-1)).toMatch(/^✓ production verified at stage /);
    expect(resumed.launcher.exitCode).toBe(0);
    expect(
      await readdir(path.join(direct.runtimeRoot, 'state/runtime/launchers')),
    ).toEqual(ids);
  }, 300_000);

  test('a runner that dies before admission fails the caller at its launcher phase and is filed on the host', async () => {
    const refused = await fixture();
    const runner = refused.config.runnerEntrypoint;
    await writeFile(
      runner,
      `if (Bun.argv[2] === 'auto') throw new Error('fixture node profile rejected at /srv/private/profile.json');\n${await readFile(runner, 'utf8')}`,
    );
    const failure = await executeDeployTransport({
      config: refused.config,
      sha: refused.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'direct',
      startedAt: new Date(),
      orchestration: [],
      executables: refused.executables,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toContain('launcher-failed at engine');
    expect(message).toContain('engine=not-admitted');
    /* The launcher's verdict names the phase and the reference; the host's words stay in its private tail. */
    expect(message).not.toMatch(/fixture node profile|\/srv\/private/);
    // The guardian publishes terminal evidence before filing its fail-open archive.
    // Wait for that distinct durable fact, not for the caller's earlier verdict.
    const attemptsRoot = path.join(refused.runtimeRoot, 'state/runtime/attempts');
    /*
     * An attempt is `<attempt>.json` or `<sha>-<attempt>.json`. The atomic writer first puts a
     * `.stitchkit-<id>.tmp` beside it and renames it over; a listing between the two saw that
     * name, and reading it after the rename failed the test with ENOENT.
     */
    const readAttempts = () =>
      readdir(attemptsRoot)
        .then((names) => names.filter((name) => name.endsWith('.json')))
        .catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return [];
          throw error;
        });
    const attempts = await untilRead(
      readAttempts,
      (found) => found.length > 0,
      10_000,
      'the transport recorded its attempt',
    );
    expect(attempts).toHaveLength(1);
    const attempt = JSON.parse(
      await readFile(
        path.join(refused.runtimeRoot, 'state/runtime/attempts', attempts[0] ?? ''),
        'utf8',
      ),
    );
    expect(attempt).toMatchObject({
      status: 'failed',
      failureKind: 'launcher-engine',
      sha: refused.sha,
    });
  }, 300_000);

  test('real finalization failure preserves the independently verified engine receipt', async () => {
    const direct = await fixture();
    /* Finalization keeps the release's runner; a file where its directory belongs refuses that. */
    const runners = path.join(direct.runtimeRoot, 'state/runtime/runners');
    await mkdir(runners, { recursive: true });
    await writeFile(path.join(runners, direct.sha), 'not a runner directory\n');
    await expect(
      executeDeployTransport({
        config: direct.config,
        sha: direct.sha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration: [],
        executables: direct.executables,
      }),
    ).rejects.toThrow('finalization-failed at finalization');
    const receipt = JSON.parse(
      await readFile(
        path.join(direct.runtimeRoot, 'state/runtime/receipts', `${direct.sha}.json`),
        'utf8',
      ),
    );
    expect(receipt.status).toBe('verified');
    expect(receipt.sha).toBe(direct.sha);
  }, 300_000);
});
