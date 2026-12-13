import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CapturedCommand, StageCaptureInput } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  stopPredecessorPm2Processes,
  supervisorHandoffCapture,
} from '../src/engine/stages/supervisor-handoff.ts';
import {
  writeLegacyPm2ApplicationManifest,
  writeSystemdApplicationManifest,
} from './fixtures/application-manifest.fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/** A serving release whose retained runtime manifest declares one legacy PM2 target. */
async function servingUnderLegacyPm2() {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(
    ReleaseOptionsSchema.parse({ ...fixture.options, sha: 'a'.repeat(40) }),
  );
  await writeLegacyPm2ApplicationManifest(
    layout.releaseRoot,
    'a'.repeat(40),
    'example-bot',
  );
  const cwd = await tempRoot('devkit-handoff-');
  const calls: string[][] = [];
  const capture = async (input: StageCaptureInput) => {
    calls.push([input.command, ...(input.args ?? [])]);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { layout, cwd, calls, capture };
}

/** The handoff with its PM2 commands answered by `answer`, the one seam the engine has. */
function handoff(
  input: Parameters<typeof stopPredecessorPm2Processes>[0],
  answer: (input: StageCaptureInput) => Promise<CapturedCommand>,
) {
  /* The handoff keeps the runner it stopped with, so its forget and restore answer here too. */
  return supervisorHandoffCapture.run(answer, () => stopPredecessorPm2Processes(input));
}

describe('a release that leaves PM2 takes its process down first', () => {
  test('the serving release’s legacy PM2 process is stopped before systemd starts and kept until it has', async () => {
    const { layout, cwd, calls, capture } = await servingUnderLegacyPm2();
    const input: Parameters<typeof stopPredecessorPm2Processes>[0] = {
      supervisorId: 'systemd',
      activeLayout: layout,
      targetBindingStrategy: 'disruptive',
      cwd,
    };

    const started = await handoff(input, capture);
    expect(started?.names).toEqual(['example-bot']);
    expect(calls).toEqual([['pm2', 'stop', 'example-bot']]);
    await started?.forget();
    expect(calls).toEqual([
      ['pm2', 'stop', 'example-bot'],
      ['pm2', 'delete', 'example-bot'],
      ['pm2', 'save', '--force'],
    ]);

    calls.length = 0;
    const refused = await handoff(input, capture);
    await refused?.restore();
    expect(calls).toEqual([
      ['pm2', 'stop', 'example-bot'],
      ['pm2', 'start', 'example-bot'],
    ]);
  });

  /* Negative controls: nothing to hand off or pm2 absent on node -> nothing touched. */
  test('a systemd predecessor, no serving release, or absent pm2 binary touches no process', async () => {
    const fixture = await createReleaseFixture();
    const systemdLayout = createReleaseLayout(
      ReleaseOptionsSchema.parse({ ...fixture.options, sha: 'b'.repeat(40) }),
    );
    await writeSystemdApplicationManifest(
      systemdLayout.releaseRoot,
      'b'.repeat(40),
      'example-bot.service',
    );
    const { layout, cwd, calls, capture } = await servingUnderLegacyPm2();

    expect(
      await handoff(
        {
          supervisorId: 'systemd',
          activeLayout: systemdLayout,
          targetBindingStrategy: 'disruptive',
          cwd,
        },
        capture,
      ),
    ).toBeNull();
    expect(
      await handoff(
        {
          supervisorId: 'systemd',
          activeLayout: null,
          targetBindingStrategy: 'disruptive',
          cwd,
        },
        capture,
      ),
    ).toBeNull();
    expect(
      await handoff(
        {
          supervisorId: 'systemd',
          activeLayout: layout,
          targetBindingStrategy: 'disruptive',
          cwd,
          hasPm2: () => false,
        },
        capture,
      ),
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  test('a zero-downtime activation is refused before anything is stopped', async () => {
    const { layout, cwd, calls, capture } = await servingUnderLegacyPm2();

    await expect(
      handoff(
        {
          supervisorId: 'systemd',
          activeLayout: layout,
          targetBindingStrategy: 'zero-downtime',
          cwd,
        },
        capture,
      ),
    ).rejects.toThrow(/supervisor-handoff-refused: .*example-bot/);
    expect(calls).toEqual([]);
  });

  test('a process PM2 already forgot is not a failure; a live refusal is', async () => {
    const { layout, cwd } = await servingUnderLegacyPm2();
    const stopAnswering = (stderr: string) =>
      handoff(
        {
          supervisorId: 'systemd',
          activeLayout: layout,
          targetBindingStrategy: 'disruptive',
          cwd,
        },
        async (input) =>
          input.args?.[0] === 'stop'
            ? { exitCode: 1, stdout: '', stderr }
            : { exitCode: 0, stdout: '', stderr: '' },
      );

    expect(
      (await stopAnswering('[PM2][ERROR] Process or Namespace example-bot not found'))
        ?.names,
    ).toEqual(['example-bot']);
    await expect(stopAnswering('connect EACCES')).rejects.toThrow(
      /supervisor-handoff-stop-refused/,
    );
  });

  /*
   * The guard: `project-fixture`, imported above, states for this process that the host's PM2 is
   * not the handoff's, so a handoff no seam answers is refused before its first command. That is
   * what keeps a test with a supervisor double off the real daemon.
   */
  test('a handoff nothing answers is refused before it reaches the host PM2', async () => {
    const { layout, cwd } = await servingUnderLegacyPm2();
    const issued: string[][] = [];

    await expect(
      stopPredecessorPm2Processes({
        supervisorId: 'systemd',
        activeLayout: layout,
        targetBindingStrategy: 'disruptive',
        cwd,
        onStopIssued: (names: readonly string[]) => issued.push([...names]),
      }),
    ).rejects.toThrow(
      /supervisor-handoff-host-pm2-refused: example-bot .*release-without-pm2/,
    );
    expect(issued).toEqual([]);
  });
});
