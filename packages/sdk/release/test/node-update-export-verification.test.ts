import { expect, test } from 'bun:test';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NODE_COMMANDS } from '../src/node/commands/commands.ts';
import { readNodeExportInventory } from '../src/node/commands/export-inventory.ts';
import { publishNodePlaneManifest } from '../src/node/read/plane-manifest.ts';
import { verifyInstalledNodeSurface } from '../src/node/update/verification.ts';

const tempRoot = temporaryRoots();

test('a healthy apps answer proves current only with the complete same-generation command surface', async () => {
  const root = await tempRoot('node-export-verification-');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
  await mkdir(paths.binRoot, { recursive: true });
  const version = '1.2.3';
  const { manifest } = await publishNodePlaneManifest({
    stateRoot: paths.stateRoot,
    nodeId: 'fixture',
    engineVersion: version,
    capabilities: [],
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture',
      environment: 'development',
      stateRoot: paths.stateRoot,
    }),
  });
  const snapshot = HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v2',
    capturedAt: new Date().toISOString(),
    catalogRevision: 0,
    revisionSha256: 'a'.repeat(64),
    outcome: 'ok',
    rows: [],
    errors: [],
    nodePlane: manifest,
    engineFreshness: {
      schema: 'node-engine-freshness/v1',
      status: 'current',
      installedVersion: version,
      authorityVersion: version,
      authorityRevision: 1,
      authorityReleaseDigest: 'a'.repeat(64),
      checkedAt: new Date().toISOString(),
      detail: 'fixture',
    },
  });
  const binary = path.join(root, 'candidate');
  /* What the candidate answers to `exports`: its own inventory, or a usage refusal (2) as a generation before the read does. */
  const exportsAnswer = path.join(root, 'exports.json');
  await writeFile(
    binary,
    [
      `#!${process.execPath}`,
      `if (Bun.argv[2] === 'exports') { const answer = await Bun.file(${JSON.stringify(exportsAnswer)}).text(); if (answer === 'usage') process.exit(2); console.log(answer); process.exit(0); }`,
      `console.log(Bun.argv[2]==='--version'?'apps ${version}':${JSON.stringify(JSON.stringify(snapshot))});`,
      '',
    ].join('\n'),
  );
  await chmod(binary, 0o755);
  for (const name of [
    'apps',
    ...Object.values(NODE_COMMANDS).map(({ command }) => command),
  ])
    await symlink(binary, path.join(paths.binRoot, name));
  const input = { paths, targetRoot: root, version };
  const answer = async (inventory: unknown) =>
    writeFile(exportsAnswer, inventory === 'usage' ? 'usage' : JSON.stringify(inventory));
  await answer(await readNodeExportInventory(paths.binRoot));
  expect(await verifyInstalledNodeSurface(input)).toMatchObject({
    version,
    resident: 'not-declared',
  });
  const command = path.join(paths.binRoot, 'node-origin-replica');
  await rm(command);
  /* The candidate no longer exports the command: the updater's own list still names it, and is not the authority. */
  const withoutCommand = await readNodeExportInventory(paths.binRoot);
  await answer({
    ...withoutCommand,
    entries: withoutCommand.entries.filter(
      (entry) => entry.command !== 'node-origin-replica',
    ),
  });
  expect(await verifyInstalledNodeSurface(input)).toMatchObject({ version });
  /* The candidate exports it and the link is missing: refused. */
  await answer(withoutCommand);
  await expect(verifyInstalledNodeSurface(input)).rejects.toThrow(
    'candidate-export-mismatch',
  );
  /* A candidate of a version that has the read must answer it: a usage refusal is a mismatch, not a fallback. */
  await answer('usage');
  await expect(verifyInstalledNodeSurface(input)).rejects.toThrow(
    'candidate-export-mismatch',
  );
  const foreign = path.join(root, 'previous');
  await writeFile(foreign, await Bun.file(binary).text());
  await chmod(foreign, 0o755);
  await symlink(foreign, command);
  await answer(await readNodeExportInventory(paths.binRoot));
  await expect(verifyInstalledNodeSurface(input)).rejects.toThrow(
    'candidate-export-mismatch',
  );
});
