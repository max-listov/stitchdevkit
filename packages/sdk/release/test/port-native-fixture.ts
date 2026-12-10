import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { DeploymentReservationRegistrySchema } from '../src/deployment/reservation-contract.ts';
import { recoverDeploymentReservations } from '../src/deployment/reservation-recovery.ts';
import { deploymentReservationFile } from '../src/deployment/reservation-registry.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import {
  PortBindingFixtureSchema,
  portBindingProject,
} from './fixtures/port-binding-config.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

export async function portNativeFixture(input: { lifetime?: 'test' | 'file' } = {}) {
  const original = await createReleaseFixture({
    ...(input.lifetime === undefined ? {} : { lifetime: input.lifetime }),
    sites: [
      {
        domain: 'api.example.invalid',
        environment: 'production',
        target: 'api',
      },
      { domain: 'example.invalid', environment: 'production', target: 'web' },
    ],
  });
  await writeFile(
    path.join(original.publisherRoot, 'scripts/build.ts'),
    "await Bun.write('build-output', 'console.log(process.env.API_PORT, process.env.PORT)');\n",
  );
  await git(original.publisherRoot, 'add', 'scripts/build.ts');
  await git(original.publisherRoot, 'commit', '-m', 'read the declared port bindings');
  await git(original.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(original.publisherRoot, 'rev-parse', 'HEAD');
  const f = { ...original, sha, options: { ...original.options, sha } };
  const stateRoot = path.join(f.root, 'node-state');
  const config = PortBindingFixtureSchema.parse({
    ...f,
    snapshotsFile: path.join(f.root, 'snapshots.json'),
    eventsFile: path.join(f.root, 'events'),
    nodeProfileFile: f.options.nodeProfileFile,
    plan: {
      ...fixtureReleasePlan,
      databaseImpact: false,
      processes: ['fixture-api', 'fixture-web'],
      processOutputs: {
        'fixture-api': ['build-output'],
        'fixture-web': ['build-output'],
      },
    },
  });
  await writeFile(config.snapshotsFile, '{}');
  await writeFile(config.eventsFile, '');
  await writeFileExactMode(f.environmentFile, 'NODE_ENV=production\n', {
    mode: 0o600,
  });
  const project = portBindingProject(config);
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity) throw new Error('identity required');
  /*
   * The ports the serving release holds: issued by the node before the release, each from a range of
   * one, so the serving processes are sealed with 3066 and 3065 and the release reuses the reservations.
   */
  await reserveFixtureDeploymentPort({
    stateRoot,
    identity,
    variable: 'API_PORT',
    range: { from: 3066, to: 3066 },
  });
  await reserveFixtureDeploymentPort({
    stateRoot,
    identity,
    variable: 'PORT',
    range: { from: 3065, to: 3065 },
  });
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    project,
    processMode: 'supervisor',
    nodeStateRoot: stateRoot,
    plan: config.plan,
  });
  await runRelease(options);
  // Seed the exact bad allocation using the real allocator, preserving serving evidence.
  const file = deploymentReservationFile(stateRoot);
  await rm(file);
  await reserveFixtureDeploymentPort({ stateRoot, identity, variable: 'API_PORT' });
  await reserveFixtureDeploymentPort({ stateRoot, identity, variable: 'PORT' });
  const bytes = await readFile(file, 'utf8');
  const request = {
    requestId: randomUUID(),
    sha: f.sha,
    expectedRevision: DeploymentReservationRegistrySchema.parse(JSON.parse(bytes))
      .revision,
    expectedDigest: createHash('sha256').update(bytes).digest('hex'),
  };
  const nodeContext = {
    nodeStateRoot: stateRoot,
    nodeProfileFile: config.nodeProfileFile,
  };
  const configFile = path.join(f.root, 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  const recover = () => recoverDeploymentReservations({ project, request, nodeContext });
  return {
    ...f,
    stateRoot,
    project,
    config,
    configFile,
    request,
    nodeContext,
    recover,
    file,
    bytes,
    identity,
  };
}
