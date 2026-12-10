import { expect, test } from 'bun:test';
import { mkdir, readdir, readlink, rename, rm, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, lstatOrNull } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { registerServingDeployment } from '../src/deployment/register-cli.ts';
import { DeploymentRootReadSchema } from '../src/deployment/roots.ts';
import { readHostAppsCatalog } from '../src/host-apps/catalog.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { publishProductRelease } from '../src/product/product-release-registry.ts';
import { ActiveRuntimeManifestInventoryReadResultSchema } from '../src/read-only/active-runtime-manifest-inventory.ts';
import { portableNodeScript } from '../src/transports/portable-userland.ts';
import { bundledAppsCli } from './fixtures/bundled-apps-cli.ts';
import {
  deployment,
  fixtureForInstall,
  nodeId,
  target,
} from './fixtures/deployment-install.ts';

/*
 * What the node keeps under the deployment's root before any install: the repository and the
 * product registry its facts name. An install neither owns nor removes them, so the state an install
 * is judged by leaves them out, and a case that starts again keeps them.
 */
const NODE_HELD = [
  'repo.git',
  'state/runtime/product-release-registry.json',
  'state/runtime/product-release-registry.json.lock',
];
const heldParents = new Set(['state', 'state/runtime']);
const isNodeHeld = (root: string, file: string) => {
  const relative = path.relative(root, file);
  /* A release reads the registry through its own `runtime` link, which names the same file. */
  return NODE_HELD.some(
    (held) =>
      relative === held ||
      relative.startsWith(`${held}/`) ||
      (held !== 'repo.git' && relative.endsWith(`/${path.basename(held)}`)),
  );
};

/** Everything an install made under the root goes; what the node holds stays. */
async function clearInstall(root: string, directory = root): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const relative = path.relative(root, file);
    if (isNodeHeld(root, file)) continue;
    if (heldParents.has(relative) && entry.isDirectory()) await clearInstall(root, file);
    else await rm(file, { recursive: true, force: true });
  }
}

async function walkSnapshotEntries(
  root: string,
  directory: string,
  collected: Array<{ file: string; isLink: boolean; isFile: boolean }>,
): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (isNodeHeld(root, file)) continue;
    collected.push({
      file,
      isLink: entry.isSymbolicLink(),
      isFile: entry.isFile(),
    });
    if (entry.isDirectory()) await walkSnapshotEntries(root, file, collected);
  }
}

async function snapshot(root: string) {
  if (!(await lstatOrNull(root))) return null;
  const entries: Array<{ file: string; isLink: boolean; isFile: boolean }> = [];
  await walkSnapshotEntries(root, root, entries);
  entries.sort((left, right) => left.file.localeCompare(right.file));
  return Promise.all(
    entries.map(async (entry) => ({
      file: entry.file,
      value: entry.isLink
        ? await readlink(entry.file)
        : entry.isFile
          ? await fileSha256(entry.file)
          : null,
    })),
  );
}

test('the first install on a node whose apps root is not /srv plans the root the node places by its profile', async () => {
  const node = await fixtureForInstall({ registered: false });
  expect(node.runtimeRoot.startsWith(`${node.fixture.root}${path.sep}`)).toBe(true);
  await node.releaseFixture('1.0.0');
  const preview = await node.invoke('plan');
  if (preview.result.status !== 'planned') throw new Error(preview.stderr);
  /* One root: the release, its repository and its product registry under the same one. */
  expect(preview.result.plan.target.runtimeRoot).toBe(node.runtimeRoot);
}, 300_000);

test('CLI previews without writes, rejects drift and installs one confirmed published artifact', async () => {
  const node = await fixtureForInstall();
  const { runtimeRoot } = node;
  const first = await node.releaseFixture('1.0.0');
  await expect(
    registerServingDeployment({ runtimeRoot, catalogFile: node.catalogFile }),
  ).rejects.toThrow('deployment-not-serving');
  const targetState = () => Promise.all([snapshot(node.nodeRoot), snapshot(runtimeRoot)]);
  const untouched = await targetState();
  const ownerBytes = await fileSha256(node.registryFile);
  const [invalid, missingBuildData, preview] = await Promise.all([
    node.invoke('apply'),
    node.invoke('plan', [], { omitBuildData: true }),
    node.invoke('plan'),
  ]);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.result).toMatchObject({ status: 'refused', code: 'invalid-request' });
  expect(missingBuildData.result).toMatchObject({
    status: 'refused',
    code: 'plan-unavailable',
  });
  expect(missingBuildData.stderr).toContain('build-data-unsupplied');
  if (preview.result.status !== 'planned') throw new Error(preview.stderr);
  expect(preview.exitCode).toBe(0);
  expect(preview.result).toMatchObject({
    installed: null,
    plan: {
      target: { nodeId, runtimeRoot },
      release: { version: first.version, sha: first.sha },
      artifact: { contentDigest: first.manifest.contentDigest },
      actions: { kind: 'adopt-and-activate', releasePlan: { outputs: ['site'] } },
    },
  });
  const firstDigest = preview.result.plan.digest;
  expect(await targetState()).toEqual(untouched);
  expect(await fileSha256(node.registryFile)).toBe(ownerBytes);
  const changedConfiguration = await node.invoke('apply', ['--confirm', firstDigest], {
    preflight: 'console.log("different effective configuration")',
  });
  expect(changedConfiguration.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
    confirmedDigest: firstDigest,
  });
  expect(await targetState()).toEqual(untouched);
  await Bun.write(node.buildDataFile, '{"products":["changed"]}\n');
  const changedBuildData = await node.invoke('apply', ['--confirm', firstDigest]);
  expect(changedBuildData.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
  });
  expect(await targetState()).toEqual(untouched);
  await Bun.write(node.buildDataFile, node.buildDataBytes);

  const foreign = path.join(node.fixture.root, 'foreign-state');
  await mkdir(foreign);
  const keptState = path.join(node.fixture.root, 'kept-state');
  for (const directory of [
    'state',
    'state/runtime/receipts',
    'state/verification',
    path.join('state/runtime/runners', first.sha),
  ]) {
    const link = path.join(runtimeRoot, directory);
    if (directory === 'state') await rename(link, keptState);
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(foreign, link);
    const linked = await targetState();
    const unsafe = await node.invoke('apply', ['--confirm', firstDigest]);
    expect(unsafe.result).toMatchObject({ status: 'refused', code: 'plan-changed' });
    /*
     * The registry the node answers with lives under `state`, so a foreign `state` is refused
     * when the registry is read, before any directory is judged; the others reach that judgement.
     */
    expect(unsafe.stderr).toContain(
      directory === 'state'
        ? `product-registry-unavailable: ENOENT: no such file or directory, open '${link}/runtime/product-release-registry.json'`
        : `deployment-install-directory-conflict: ${link}`,
    );
    expect(await targetState()).toEqual(linked);
    expect(await readdir(foreign)).toEqual([]);
    if (directory === 'state') {
      await unlink(link);
      await rename(keptState, link);
    }
    await clearInstall(runtimeRoot);
  }

  await Bun.write(
    node.profileFile,
    JSON.stringify({ ...node.profile, environment: 'recovery' }),
  );
  const moved = await targetState();
  const staleNode = await node.invoke('apply', ['--confirm', firstDigest]);
  expect(staleNode.exitCode).toBe(1);
  expect(staleNode.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
    confirmedDigest: firstDigest,
  });
  expect(await targetState()).toEqual(moved);
  await Bun.write(node.profileFile, JSON.stringify(node.profile));
  const latest = await node.releaseFixture('1.0.1');
  const staleRelease = await node.invoke('apply', ['--confirm', firstDigest]);
  expect(staleRelease.exitCode).toBe(1);
  expect(staleRelease.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
    confirmedDigest: firstDigest,
  });
  const [current, pinned] = await Promise.all([
    node.invoke('plan'),
    node.invoke('plan', ['--version', first.version]),
  ]);
  if (current.result.status !== 'planned') throw new Error(current.stderr);
  const digest = current.result.plan.digest;
  expect(staleRelease.result).toMatchObject({ currentDigest: digest });
  expect(pinned.result).toMatchObject({
    status: 'planned',
    plan: { release: { requestedVersion: first.version, sha: first.sha } },
  });
  expect(await targetState()).toEqual(untouched);

  const deliveredIndex = path.join(latest.artifactRoot, 'site', 'index.html');
  await Bun.write(deliveredIndex, 'changed bytes');
  const staleArtifact = await node.invoke('apply', ['--confirm', digest]);
  expect(staleArtifact.result).toMatchObject({ status: 'refused', code: 'plan-changed' });
  expect(staleArtifact.stderr).toContain('digest-mismatch');
  expect(await targetState()).toEqual(untouched);
  await Bun.write(deliveredIndex, latest.html);

  const realArtifact = `${latest.artifactRoot}-fixture-original`;
  await rename(latest.artifactRoot, realArtifact);
  await symlink(realArtifact, latest.artifactRoot);
  const linkedArtifact = await node.invoke('apply', ['--confirm', digest]);
  expect(linkedArtifact.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
  });
  expect(linkedArtifact.stderr).toContain(
    'deployment-install-artifact-root-not-a-directory',
  );
  expect(await targetState()).toEqual(untouched);
  await unlink(latest.artifactRoot);
  await rename(realArtifact, latest.artifactRoot);

  await Bun.write(
    path.join(runtimeRoot, 'releases', latest.sha, 'unowned.txt'),
    'foreign',
  );
  const unownedTarget = await targetState();
  const unowned = await node.invoke('apply', ['--confirm', digest]);
  expect(unowned.result).toMatchObject({ status: 'refused', code: 'plan-changed' });
  expect(unowned.stderr).toContain('deployment-install-unowned-candidate');
  expect(await targetState()).toEqual(unownedTarget);
  await clearInstall(runtimeRoot);

  const dirtyCandidate = path.join(
    runtimeRoot,
    'releases',
    latest.sha,
    '.devkit-prewarm.json',
  );
  await Bun.write(dirtyCandidate, '{}');
  const prewarmed = await targetState();
  const foreignCandidate = await node.invoke('apply', ['--confirm', digest]);
  expect(foreignCandidate.result).toMatchObject({
    status: 'refused',
    code: 'plan-changed',
  });
  expect(foreignCandidate.stderr).toContain(
    'deployment-install-prewarmed-candidate-conflict',
  );
  expect(await targetState()).toEqual(prewarmed);
  await clearInstall(runtimeRoot);

  const published = await fileSha256(node.registryFile);
  const [one, two] = await Promise.all([
    node.invoke('apply', ['--confirm', digest]),
    node.invoke('apply', ['--confirm', digest]),
  ]);
  if (one.exitCode !== 0 || two.exitCode !== 0)
    throw new Error(`${one.stderr}\n${two.stderr}`);
  expect(one.stderr + two.stderr).toContain('fixture preflight');
  expect([one.result.status, two.result.status].sort()).toEqual([
    'already-installed',
    'installed',
  ]);
  expect(one.result).toMatchObject({
    plan: { digest },
    installed: {
      version: latest.version,
      sha: latest.sha,
      contentDigest: latest.manifest.contentDigest,
    },
  });
  expect(
    await Bun.file(path.join(runtimeRoot, 'current', 'site', 'index.html')).text(),
  ).toBe(latest.html);
  const catalog = await readHostAppsCatalog(node.catalogFile);
  expect(catalog.deployments).toHaveLength(1);
  expect(catalog.deployments[0]).toMatchObject({
    releaseSha: latest.sha,
    identity: {
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
  });
  expect(await readdir(path.join(runtimeRoot, 'releases'))).toEqual([latest.sha]);
  const retained = path.join(runtimeRoot, 'state', 'runtime', 'runners', latest.sha);
  const appsEntrypoint = await bundledAppsCli();
  const [checksum, retainedRunner, apps, assignedRoot, manifests] = await Promise.all([
    runProcess(
      ['bash', '-c', portableNodeScript('devkit_sha256_check_quiet checksums.sha256')],
      retained,
    ),
    runProcess(['bun', 'release-runner.js', 'runtime-root'], retained, {
      environmentWith: node.nodeEnvironment,
    }),
    runProcess(['bun', appsEntrypoint, 'list', '--json'], node.fixture.publisherRoot, {
      environmentWith: node.nodeEnvironment,
    }),
    runProcess(
      [
        'bun',
        appsEntrypoint,
        'deployment-root',
        'fixture',
        'primary',
        'production',
        '--json',
      ],
      node.fixture.publisherRoot,
      { environmentWith: node.nodeEnvironment },
    ),
    runProcess(['bun', 'release-runner.js', 'active-runtime-manifest-read'], retained, {
      environmentWith: node.nodeEnvironment,
    }),
  ]);
  expect(checksum.exitCode).toBe(0);
  expect(retainedRunner).toMatchObject({ exitCode: 0, stdout: runtimeRoot });
  if (apps.exitCode !== 0) throw new Error(apps.stderr);
  const snapshotResult = HostAppsSnapshotSchema.parse(JSON.parse(apps.stdout));
  expect(snapshotResult.rows[0]).toMatchObject({
    identity: {
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
    activeReleaseSha: latest.sha,
    productRelease: { version: latest.version },
  });
  expect(assignedRoot.exitCode).toBe(0);
  expect(DeploymentRootReadSchema.parse(JSON.parse(assignedRoot.stdout))).toMatchObject({
    identity: deployment,
    runtimeRoot,
  });
  if (manifests.exitCode !== 0) throw new Error(manifests.stderr);
  expect(
    ActiveRuntimeManifestInventoryReadResultSchema.parse(JSON.parse(manifests.stdout)),
  ).toMatchObject({
    status: 'ok',
    deployments: [
      {
        manifest: {
          releaseSha: latest.sha,
          productRelease: { release: { version: latest.version } },
        },
      },
    ],
  });
  const installed = await targetState();
  expect((await node.invoke('apply', ['--confirm', digest])).result.status).toBe(
    'already-installed',
  );
  expect(await targetState()).toEqual(installed);
  expect(await fileSha256(node.registryFile)).toBe(published);

  const artifact = latest.publication.artifacts.find((one) => one.target === target);
  if (!artifact) throw new Error('fixture publication is missing its artifact');
  await publishProductRelease({
    registryFile: node.registryFile,
    release: latest.publication.release,
    artifact: { ...artifact, target: 'other' },
  });
  expect((await node.invoke('apply', ['--confirm', digest])).result.status).toBe(
    'already-installed',
  );
  expect(await targetState()).toEqual(installed);

  await Bun.write(
    path.join(runtimeRoot, 'current', 'site', 'index.html'),
    'changed after install',
  );
  const altered = await targetState();
  const badReadback = await node.invoke('apply', ['--confirm', digest]);
  expect(badReadback.result).toMatchObject({ status: 'refused' });
  expect(badReadback.stderr).toContain(
    'deployment-install-artifact-does-not-match-published-outputs',
  );
  expect(await targetState()).toEqual(altered);
}, 90_000);
