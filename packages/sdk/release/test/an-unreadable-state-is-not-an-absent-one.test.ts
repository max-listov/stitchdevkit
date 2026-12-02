import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { LauncherEvidenceSchema } from '../src/artifact/launcher-evidence.ts';
import { recordPreAdmissionFailure } from '../src/artifact/launcher-pre-admission.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  deploymentRetirementFile,
  readDeploymentRetirement,
} from '../src/deployment/retirement.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import { inspectLogFile } from '../src/epochs/log-file-safety.ts';
import { readProcessBindings } from '../src/host-apps/binding-projection.ts';
import {
  nodeCapabilityFile,
  readNodeCapabilityOutcome,
} from '../src/host-apps/node-identity.ts';
import { readHostAppsOwnership } from '../src/host-apps/ownership.ts';
import {
  nodePlaneManifestFile,
  readNodePlaneManifest,
} from '../src/node/read/plane-manifest.ts';
import { readNodePublications } from '../src/node/release/publication-registry.ts';
import { readNodeRouteRegistry } from '../src/node/route/registry.ts';
import {
  nodeSurfaceFile,
  readInstalledNodeSurface,
  readInstalledNodeSurfaceOutcome,
} from '../src/node/update/surface.ts';
import { readWorktreeSummary } from '../src/node/worktree/read.ts';
import { recordNodePublication } from './fixtures/node-publication-record.ts';

const temp = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'project-a',
  deploymentId: 'deployment-a',
  environment: 'production',
};

/*
 * A node's own registries and records decide what it reports and what it overwrites. Each
 * reader below answers "nothing" for a file that is not there and refuses for a file that is
 * there and cannot be read: a directory where the file belongs fails the read for root and
 * non-root alike. The refusal matters most where the next write reads the value back, so a
 * registry read as empty would be written over and restart its revision.
 */

/** A state root with the given file replaced by a directory, and one where it was never made. */
async function stateRoots(file: (root: string) => string) {
  const unreadable = await temp('devkit-unreadable-state-');
  await mkdir(file(unreadable), { recursive: true });
  const absent = await temp('devkit-absent-state-');
  return { unreadable, absent };
}

test('the publication registry is empty when absent and refuses when unreadable, and a record never overwrites it', async () => {
  const { unreadable, absent } = await stateRoots((root) =>
    path.join(root, 'runtime', 'publications.json'),
  );
  expect(await readNodePublications(absent)).toMatchObject({
    revision: 0,
    publications: [],
  });
  await expect(readNodePublications(unreadable)).rejects.toMatchObject({
    message: expect.stringContaining('node-publication-registry-unavailable'),
    cause: expect.objectContaining({ code: 'EISDIR' }),
  });
  await expect(
    recordNodePublication({
      stateRoot: unreadable,
      publication: {
        version: '1.0.0',
        candidateSha: 'a'.repeat(40),
        channel: 'stable',
        boundary: 'release-verified',
        verified: true,
        tagObject: null,
        suiteDigest: null,
        channelRevision: null,
        sealedAt: '2026-10-01T00:00:00.000Z',
        recordedAt: '2026-10-01T00:00:00.000Z',
      },
    }),
  ).rejects.toThrow('node-publication-registry-unavailable');
});

test('the route registry is empty when absent and refuses when unreadable', async () => {
  const { unreadable, absent } = await stateRoots((root) =>
    path.join(root, 'runtime', 'routes.json'),
  );
  expect(await readNodeRouteRegistry(absent)).toMatchObject({ revision: 0, routes: [] });
  await expect(readNodeRouteRegistry(unreadable)).rejects.toThrow(
    'node-route-registry-unavailable',
  );
});

test('the deployment root registry, the capability record and the surface read absent only for a missing file', async () => {
  const roots = await stateRoots((root) => path.join(root, 'deployment-roots.json'));
  expect(await readDeploymentRootRegistry(roots.absent)).toMatchObject({ revision: 0 });
  await expect(readDeploymentRootRegistry(roots.unreadable)).rejects.toMatchObject({
    code: 'EISDIR',
  });

  const capability = await stateRoots((root) => nodeCapabilityFile(root));
  expect(await readNodeCapabilityOutcome(capability.absent)).toEqual({
    status: 'not-installed',
  });
  await expect(readNodeCapabilityOutcome(capability.unreadable)).rejects.toMatchObject({
    code: 'EISDIR',
  });

  const surface = await stateRoots((root) => nodeSurfaceFile(root));
  expect(await readInstalledNodeSurfaceOutcome(surface.absent)).toMatchObject({
    status: 'absent',
  });
  /* An unreadable surface must not read as the current one, which would turn unknown compatibility into permission. */
  await expect(readInstalledNodeSurfaceOutcome(surface.unreadable)).rejects.toMatchObject(
    {
      code: 'EISDIR',
    },
  );
  await expect(readInstalledNodeSurface(surface.unreadable)).rejects.toMatchObject({
    code: 'EISDIR',
  });
});

test('the plane manifest and the retirement are null when absent and refuse when unreadable', async () => {
  const manifest = await stateRoots((root) => nodePlaneManifestFile(root));
  expect(await readNodePlaneManifest(manifest.absent)).toBeNull();
  await expect(readNodePlaneManifest(manifest.unreadable)).rejects.toMatchObject({
    code: 'EISDIR',
  });

  const retirement = await stateRoots((root) => deploymentRetirementFile(root, identity));
  expect(await readDeploymentRetirement(retirement.absent, identity)).toBeNull();
  await expect(
    readDeploymentRetirement(retirement.unreadable, identity),
  ).rejects.toMatchObject({ code: 'EISDIR' });
});

test('process bindings are null for a release without metadata and refuse when the metadata cannot be read', async () => {
  const runtimeRoot = await temp('devkit-bindings-');
  const sha = 'c'.repeat(40);
  expect(await readProcessBindings({ runtimeRoot, activeReleaseSha: sha })).toBeNull();
  await mkdir(path.join(runtimeRoot, 'releases', sha, '.release.json'), {
    recursive: true,
  });
  await expect(
    readProcessBindings({ runtimeRoot, activeReleaseSha: sha }),
  ).rejects.toMatchObject({ code: 'EISDIR' });
});

test('ownership reads no tombstones from a node that retired nothing, and refuses when its records cannot be listed', async () => {
  const absent = await temp('devkit-ownership-absent-');
  expect(await readHostAppsOwnership({ stateRoot: absent })).toMatchObject({
    tombstones: [],
    quarantinedPorts: [],
  });
  const unreadable = await temp('devkit-ownership-unreadable-');
  await writeFile(
    path.join(unreadable, 'retirements'),
    'a file where the records belong',
  );
  await expect(readHostAppsOwnership({ stateRoot: unreadable })).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});

test('a log file below a missing parent is absent, and below a parent that cannot be resolved the inspection raises', async () => {
  const root = await temp('devkit-log-parent-');
  expect(await inspectLogFile(path.join(root, 'nothing', 'app.log'))).toEqual({
    status: 'absent',
  });
  await writeFile(path.join(root, 'a-file'), 'x');
  await expect(
    inspectLogFile(path.join(root, 'a-file', 'app.log')),
  ).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});

test('a worktree witness is absent for a missing path and raises for one that cannot be read', async () => {
  const root = await temp('devkit-witness-');
  await writeFile(path.join(root, 'a-file'), 'x');
  const git = async (args: readonly string[]) => ({
    code: 0,
    stdout: args[0] === 'status' ? '' : args[0] === 'rev-parse' ? 'e'.repeat(40) : 'main',
    stderr: '',
  });
  const summary = await readWorktreeSummary({ root, git, witnesses: ['absent'] });
  expect(summary.witnesses).toEqual([
    { at: 'absent', present: false, digest: null, entries: 0, truncated: false },
  ]);
  await expect(
    readWorktreeSummary({ root, git, witnesses: ['a-file/below'] }),
  ).rejects.toMatchObject({ code: 'ENOTDIR' });
});

test('a pre-admission failure is not filed when the engine evidence cannot be read', async () => {
  const runtimeRoot = await temp('devkit-pre-admission-');
  /* `invocations` is a file, so the pointer for this invocation can be neither seen nor ruled out. */
  await mkdir(path.join(runtimeRoot, 'state/runtime'), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/invocations'),
    'a file where the pointers belong',
  );
  const invocationId = '33333333-3333-4333-8333-333333333333';
  const launcher = LauncherEvidenceSchema.parse({
    schema: 'release-launcher-evidence/v1',
    invocationId,
    sha: 'd'.repeat(40),
    state: 'terminal',
    acceptedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    pid: null,
    processIdentity: null,
    exitCode: 1,
    phase: 'engine',
    diagnosticRef: `lla1_${invocationId}`,
    stderrBytes: 0,
    stderrComplete: true,
    stderrSha256: null,
  });
  await expect(
    recordPreAdmissionFailure({
      runtimeRoot,
      launcher,
      observation: null,
      observationStateRoot: null,
      launcherRoot: path.join(runtimeRoot, 'state/runtime/launchers', invocationId),
    }),
  ).rejects.toMatchObject({ code: 'ENOTDIR' });
});
