import { beforeAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { deploymentReservationFile } from '../src/deployment/reservation-registry.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

/*
 * The node's reservation registry is read by every DevKit version on the node at once, and
 * `deployment-reservations/v1` is strict as released. So the registry this version writes with a
 * standby port in it is read here by the v1 reader of the last release before standby ports,
 * DevKit 0.309.1, taken from its tag: it must parse, and it must count the standby port as taken.
 * The control is the shape this version first wrote, a `standbyPort` field on the role's entry,
 * which that reader refuses whole.
 */

const RELEASED = 'v0.309.1';
const repository = path.resolve(import.meta.dir, '../../../..');
const roots = temporaryRoots({ lifetime: 'file' });
let released = '';

beforeAll(async () => {
  released = await roots('devkit-0-309-');
  const archive = path.join(released, 'sdk.tar');
  await requireProcess(
    ['git', 'archive', '--output', archive, RELEASED, 'packages/sdk'],
    repository,
  );
  await requireProcess(['tar', '-xf', archive, '-C', released], released);
  const releasedNodeModules = path.join(released, 'node_modules');
  await mkdir(releasedNodeModules, { recursive: true });
  const presentEntries = new Set(await readdir(path.join(repository, 'node_modules')));
  for (const entry of presentEntries) {
    await symlink(
      path.join(repository, 'node_modules', entry),
      path.join(releasedNodeModules, entry),
    );
  }
  /*
   * v0.309.1's `node/port-map.ts` statically imports transitive dependencies retired in 0.310.
   * Provide throwing stubs for any dependency declared by v0.309.1 that is absent from the
   * current workspace so module resolution succeeds while proving port-map reading never invokes them.
   */
  const releasedManifest = JSON.parse(
    await readFile(path.join(released, 'packages/sdk/package.json'), 'utf8'),
  );
  const declaredDeps = Object.keys(releasedManifest.dependencies ?? {});
  for (const removedDep of declaredDeps) {
    if (
      removedDep.includes('/') ||
      presentEntries.has(removedDep) ||
      existsSync(path.join(repository, 'node_modules', removedDep)) ||
      existsSync(path.join(repository, 'packages/sdk/node_modules', removedDep))
    ) {
      continue;
    }
    const depDir = path.join(releasedNodeModules, removedDep);
    await mkdir(depDir, { recursive: true });
    await writeFile(
      path.join(depDir, 'package.json'),
      JSON.stringify({ name: removedDep, main: 'index.js' }),
    );
    await writeFile(
      path.join(depDir, 'index.js'),
      `module.exports = new Proxy({}, { get() { throw new Error(${JSON.stringify(`${removedDep} must never be invoked while reading v0.309.1 port map`)}); } });\n`,
    );
  }
  await symlink(
    path.join(repository, 'packages/sdk/node_modules'),
    path.join(released, 'packages/sdk/node_modules'),
  );
  /* The released readers, run as that release runs them: strict v1, then the port map. */
  await writeFile(
    path.join(released, 'read.ts'),
    [
      "import { readFile } from 'node:fs/promises';",
      "import path from 'node:path';",
      "import { DeploymentReservationRegistrySchema } from './packages/sdk/release/src/deployment/reservation-contract.ts';",
      "import { readNodePortMap } from './packages/sdk/release/src/node/port-map.ts';",
      'const stateRoot = process.argv[2] ?? "";',
      "const file = path.join(stateRoot, 'deployment-reservations.json');",
      "const parsed = DeploymentReservationRegistrySchema.safeParse(JSON.parse(await readFile(file, 'utf8')));",
      'if (!parsed.success) { console.log(JSON.stringify({ refused: parsed.error.issues.map((issue) => issue.code) })); process.exit(0); }',
      'const map = await readNodePortMap({ stateRoot });',
      'console.log(JSON.stringify({ rows: map.deployments.map((row) => [row.variable, row.port]), free: map.free }));',
    ].join('\n'),
  );
}, 300_000);

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const range = { from: 41_400, to: 41_403 };

async function readWithRelease(stateRoot: string): Promise<unknown> {
  const result = await runProcess(
    [process.execPath, path.join(released, 'read.ts'), stateRoot],
    released,
  );
  if (result.exitCode !== 0)
    throw new Error(`${RELEASED} reader failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test(`a registry with a standby port is read by the ${RELEASED} reader, which counts the port as taken`, async () => {
  const stateRoot = await roots('standby-registry-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity,
    variable: 'api:PORT',
    standby: true,
  });
  expect(await readWithRelease(stateRoot)).toEqual({
    rows: [
      ['api:PORT', 41_400],
      ['devkit-standby-api:PORT', 41_401],
    ],
    free: [41_402, 41_403],
  });
});

test(`the control: a standby port written as a field of the role's entry fails the ${RELEASED} reader whole`, async () => {
  const stateRoot = await roots('standby-field-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity,
    variable: 'api:PORT',
  });
  const file = deploymentReservationFile(stateRoot);
  const registry = JSON.parse(await readFile(file, 'utf8'));
  registry.reservations[0].standbyPort = 41_401;
  await writeFile(file, JSON.stringify(registry));
  expect(await readWithRelease(stateRoot)).toEqual({ refused: ['unrecognized_keys'] });
});
