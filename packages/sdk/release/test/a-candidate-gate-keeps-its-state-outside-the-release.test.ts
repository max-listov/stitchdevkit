import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  candidateGateStateRoot,
  gateEnvironmentFor,
  releaseEnvironmentFor,
} from '../src/engine/release-binding.ts';
import { runReleaseGateBatches } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * The gates a release ran on its candidate were given the deployment's state root, so a test
 * that kept its spool under it wrote into the state the serving release reads, and a test that
 * ignored it wrote into the tree the release ships. A candidate's gates get a root of their own.
 */
test("a candidate's gate writes its state under the candidate's root, not the tree and not the deployment's state", async () => {
  const fixture = await createReleaseFixture();
  const writing = {
    executable: 'sh',
    args: [
      '-c',
      'mkdir -p "$DEVKIT_RELEASE_STATE_ROOT/logs" && echo spool > "$DEVKIT_RELEASE_STATE_ROOT/logs/audit" && printf %s "$APP_STATE" > "$DEVKIT_RELEASE_STATE_ROOT/declared"',
    ],
  };
  const project = boundReleaseProject({
    ...fixture.project,
    processes: fixture.project.processes.map((process, index) =>
      index === 0
        ? { ...process, stateRootEnv: [...process.stateRootEnv, 'APP_STATE'] }
        : process,
    ),
    commands: { ...fixture.project.commands, gates: writing },
    componentCommands: undefined,
  });
  const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  const layout = createReleaseLayout(options);
  await mkdir(layout.releaseRoot, { recursive: true });
  const stale = path.join(path.dirname(candidateGateStateRoot(options)), 'f'.repeat(40));
  await mkdir(stale, { recursive: true });

  const environment = await gateEnvironmentFor(options);
  await runReleaseGateBatches({
    project,
    projectRoot: layout.releaseRoot,
    env: environment,
  });

  const own = candidateGateStateRoot(options);
  expect(environment.DEVKIT_RELEASE_STATE_ROOT).toBe(own);
  expect(await readFile(path.join(own, 'logs/audit'), 'utf8')).toBe('spool\n');
  expect(await readFile(path.join(own, 'declared'), 'utf8')).toBe(own);
  expect(await readdir(layout.releaseRoot)).not.toContain('logs');
  expect(
    await stat(path.join(layout.stateRoot, 'logs/audit')).catch(() => null),
  ).toBeNull();
  /* Another candidate's root goes when this one is made. */
  expect(await stat(stale).catch(() => null)).toBeNull();
  /* The control: install, build and the serving processes keep the deployment's state root. */
  expect(releaseEnvironmentFor(options).DEVKIT_RELEASE_STATE_ROOT).toBe(layout.stateRoot);
});
