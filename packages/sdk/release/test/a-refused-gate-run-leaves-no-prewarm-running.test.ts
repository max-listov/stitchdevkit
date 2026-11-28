import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';
import {
  gatesBesidePrewarm,
  PrewarmOfARefusedRelease,
} from '../src/transports/gates-beside-prewarm.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

/** A promise the test settles itself, so the order of events is the test's and not the clock's. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('gates beside a prewarm', () => {
  test('a refusal stops the prewarm and is answered only once the prewarm has stopped', async () => {
    const gates = deferred<string>();
    const stopped = deferred<void>();
    const events: string[] = [];
    let reason: unknown = null;
    const answered = gatesBesidePrewarm(
      () => gates.promise,
      (signal) =>
        new Promise<void>((_, fail) => {
          signal.addEventListener('abort', () => {
            reason = signal.reason;
            events.push('prewarm stopping');
            stopped.promise.then(() => {
              events.push('prewarm stopped');
              fail(signal.reason);
            });
          });
        }),
    ).then(
      () => events.push('answered: released'),
      (error: unknown) => events.push(`answered: ${String(error)}`),
    );
    gates.reject(new Error('gate-failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['prewarm stopping']);
    expect(reason).toBeInstanceOf(PrewarmOfARefusedRelease);
    stopped.resolve();
    await answered;
    expect(events).toEqual([
      'prewarm stopping',
      'prewarm stopped',
      'answered: Error: gate-failed',
    ]);
  });

  test('a prewarm that fails first waits for the gates, and fails the release after them', async () => {
    const gates = deferred<string>();
    const events: string[] = [];
    const answered = gatesBesidePrewarm(
      () => gates.promise.finally(() => events.push('gates finished')),
      () => Promise.reject(new Error('prewarm-failed')),
    ).then(
      () => events.push('answered: released'),
      (error: unknown) => events.push(`answered: ${String(error)}`),
    );
    await Promise.resolve();
    expect(events).toEqual([]);
    gates.resolve('gated');
    await answered;
    expect(events).toEqual(['gates finished', 'answered: Error: prewarm-failed']);
  });

  test('passed gates and a finished prewarm answer with what the gates proved', async () => {
    let aborted = false;
    expect(
      await gatesBesidePrewarm(
        async () => 'gated',
        async (signal) => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        },
      ),
    ).toBe('gated');
    expect(aborted).toBe(false);
  });

  test('a direct release refused by its gates leaves nothing staged on the node and nothing running', async () => {
    const fixture = await createLoopbackDeployFixture();
    /*
     * The gate refuses at the moment the prewarm has put its files on the node: it waits for the
     * staging this process makes in the node's /tmp, then fails. Bounded, so a prewarm that never
     * stages turns into a red test rather than a hang.
     */
    const staging = `/tmp/stitchdevkit-release-${process.pid}-`;
    const project = defineReleaseProject({
      ...fixture.config.project,
      componentCommands: {
        builds: fixture.config.project.componentCommands?.builds ?? {},
        gates: {
          'service-gate': {
            executable: 'bash',
            args: [
              '-c',
              `for _ in $(seq 1 600); do ls -d ${staging}* >/dev/null 2>&1 && { echo 'gate refused while the prewarm staged' >&2; exit 1; }; sleep 0.05; done; echo 'the prewarm never staged' >&2; exit 2`,
            ],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
      },
    });
    const invocationId = randomUUID();
    const progress = new ReleaseProgress(
      path.join(await tempRoot('refused-gate-stream-'), 'stream.ndjson'),
      invocationId,
      { write: () => {} },
    );
    const orchestration: Parameters<typeof executeDeployTransport>[0]['orchestration'] =
      [];
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const refusal = await withReleaseProgress(progress, () =>
      executeDeployTransport({
        config: { ...fixture.config, project },
        invocationId,
        sha: fixture.sha,
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration,
        executables: fixture.executables,
      }),
    )
      .then(
        () => null,
        (cause: unknown) => cause,
      )
      .finally(() => {
        log.mockRestore();
        error.mockRestore();
        progress.dispose();
      });
    expect(String(refusal)).toContain('Release gate wave 1 failed');
    expect(await Bun.file(progress.gateOutputFile('service-gate')).text()).toContain(
      'gate refused while the prewarm staged',
    );
    /* Answered after the prewarm stopped: its staging is gone and its time is accounted. */
    const left = await Array.fromAsync(
      new Bun.Glob(`stitchdevkit-release-${process.pid}-*`).scan({
        cwd: '/tmp',
        onlyFiles: false,
      }),
    );
    expect(left).toEqual([]);
    expect(orchestration.map((timing) => timing.id)).toContain('prewarm');
    /* No prewarm reached the node's launcher: nothing was prepared there for a refused release. */
    expect(existsSync(path.join(fixture.runtimeRoot, 'releases'))).toBe(false);
  }, 180_000);
});
