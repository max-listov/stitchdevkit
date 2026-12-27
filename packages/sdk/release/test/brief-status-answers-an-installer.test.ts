import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { ProductBriefStatusSchema } from 'stitchkit/products';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  DevkitBriefStatusSchema,
  readDevkitBriefStatus,
  renderDevkitBriefStatus,
} from '../src/node/update/brief-status.ts';
import { writeNodeDevBuild } from '../src/node/update/dev-build.ts';
import { holdNodeSurface } from '../src/node/update/hold.ts';

const roots = temporaryRoots();
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/devkit-cli.ts');

/** `devkit status --brief --json` of a node living under `targetRoot`. */
async function brief(targetRoot: string) {
  let out = '';
  const code = await runDevkitCli({
    args: ['status', '--brief', '--json'],
    env: { CI: '1' },
    location: { platform: 'linux', targetRoot },
    stdout: (text) => {
      out += text;
    },
    stderr: () => undefined,
  });
  expect(code).toBe(0);
  expect(out.trimEnd()).not.toContain('\n');
  const parsed: unknown = JSON.parse(out);
  DevkitBriefStatusSchema.parse(parsed);
  return { raw: out, status: ProductBriefStatusSchema.parse(parsed) };
}

describe('devkit status --brief --json', () => {
  test('a machine that is no node answers all the same', async () => {
    const { status } = await brief(await roots('brief-status-'));
    expect(status).toEqual({
      tool: 'stitchdevkit',
      version: packageMetadata.version,
      daemonVersion: null,
      configured: false,
      daemonState: 'unconfigured',
      update: null,
      build: { kind: 'development' },
    });
    expect(status.servers).toBeUndefined();
    expect(status.mcp).toBeUndefined();
    expect(status.problem).toBeUndefined();
  });

  test('a node says whether its services listen, and what its updates are held at', async () => {
    const root = await roots.shortRoot('brief-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
    await mkdir(paths.stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(paths.libraryRoot, { recursive: true });
    await symlink('versions/0.300.0', path.join(paths.libraryRoot, 'current'));
    expect((await brief(root)).status).toMatchObject({
      daemonVersion: '0.300.0',
      daemonState: 'stopped',
      build: { kind: 'development' },
    });
    await mkdir(path.dirname(paths.residentReadSocket), { recursive: true });
    const server = createServer((connection) => connection.destroy());
    await once(server.listen(paths.residentReadSocket), 'listening');
    expect((await brief(root)).status.daemonState).toBe('running');
    server.close();
    await once(server, 'close');
    expect((await brief(root)).status.daemonState).toBe('stopped');

    await holdNodeSurface({
      stateRoot: paths.stateRoot,
      reason: 'a repair is under way',
      version: '0.300.0',
    });
    expect((await brief(root)).status.update).toEqual({
      maxVersion: '0.300.0',
      reason: 'a repair is under way',
    });
    /* Damaged hold still exits 0 and names the problem in one plain sentence without a path. */
    await writeFile(path.join(paths.stateRoot, 'surface-hold.json'), 'not json');
    const damagedHold = await brief(root);
    expect(damagedHold.status.update).toBeNull();
    expect(damagedHold.status.problem).toBe('The update hold cannot be read');
    expect(damagedHold.raw).not.toContain(paths.stateRoot);
    expect(damagedHold.raw).not.toContain('surface-hold.json');
  });

  test('build.kind separates release builds from working-tree and dev-delivered builds', async () => {
    const root = await roots('brief-build-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(paths.libraryRoot, { recursive: true });
    await symlink('versions/0.300.0', path.join(paths.libraryRoot, 'current'));

    /* A clean release package on a signed generation reports release. */
    const releaseStatus = await readDevkitBriefStatus({
      platform: 'linux',
      targetRoot: root,
      packageBuild: 'release',
    });
    expect(ProductBriefStatusSchema.parse(releaseStatus).build).toEqual({
      kind: 'release',
    });
    expect(releaseStatus.problem).toBeUndefined();

    /* A working-tree build reports development regardless of its version string. */
    const treeStatus = await readDevkitBriefStatus({
      platform: 'linux',
      targetRoot: root,
      packageBuild: 'tree',
    });
    expect(ProductBriefStatusSchema.parse(treeStatus).build).toEqual({
      kind: 'development',
    });
    expect(renderDevkitBriefStatus(treeStatus)).toContain('(development)');

    /* A -dev.<hash> generation symlink marks development even without dev-build.json. */
    const devSlotRoot = await roots('brief-dev-slot-');
    const devSlotPaths = hostAppsPlatformPaths({
      platform: 'linux',
      targetRoot: devSlotRoot,
    });
    await mkdir(devSlotPaths.libraryRoot, { recursive: true });
    await symlink(
      '0.300.0-dev.0123456789ab',
      path.join(devSlotPaths.libraryRoot, 'current'),
    );
    const devSlotStatus = await readDevkitBriefStatus({
      platform: 'linux',
      targetRoot: devSlotRoot,
      packageBuild: 'release',
    });
    expect(ProductBriefStatusSchema.parse(devSlotStatus).build).toEqual({
      kind: 'development',
    });
    expect(devSlotStatus.daemonVersion).toBe('0.300.0');

    /* An active dev-build record marks the node as development even under a release package. */
    const buildHash = 'a'.repeat(64);
    await writeNodeDevBuild(paths.stateRoot, {
      schema: 'node-dev-delivery/v1',
      buildHash,
      generationName: `0.300.0-dev.${buildHash.slice(0, 12)}`,
      baseVersion: '0.300.0',
      installedAt: '2026-12-26T10:00:00.000Z',
      previousReleaseVersion: '0.299.0',
      previousBinarySha256: null,
      holdCreatedByDevDelivery: true,
      sourceLabel: 'working-tree',
    });
    const devRecordStatus = await readDevkitBriefStatus({
      platform: 'linux',
      targetRoot: root,
      packageBuild: 'release',
    });
    expect(ProductBriefStatusSchema.parse(devRecordStatus).build).toEqual({
      kind: 'development',
    });
    expect(devRecordStatus.problem).toBeUndefined();

    /* A damaged dev-build record surfaces a plain problem sentence without paths or raw errors. */
    await writeFile(path.join(paths.stateRoot, 'dev-build.json'), '{broken');
    const damagedDev = await readDevkitBriefStatus({
      platform: 'linux',
      targetRoot: root,
      packageBuild: 'release',
    });
    expect(ProductBriefStatusSchema.parse(damagedDev).problem).toBe(
      'The development build record cannot be read',
    );
    expect(JSON.stringify(damagedDev)).not.toContain(paths.stateRoot);
    expect(JSON.stringify(damagedDev)).not.toContain('dev-build.json');
  });

  test('a damaged node profile returns a plain problem without paths, error text or secrets', async () => {
    const root = await roots('brief-profile-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
    const canary = 'canary-secret-token-48291037';
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      `{"schema":"host-apps-profile/v1","secret":"${canary}", broken`,
    );

    const { raw, status } = await brief(root);
    expect(status.configured).toBe(false);
    expect(status.problem).toBe('The node profile cannot be read');
    expect(raw).not.toContain(canary);
    expect(raw).not.toContain(root);
    expect(raw).not.toContain('profile.json');
    expect(raw).not.toContain('SyntaxError');
  });

  test('exits 0 with one JSON line under an empty HOME and no network, leaking no secrets', async () => {
    const emptyHome = await roots('brief-empty-home-');
    const nodeRoot = await roots('brief-empty-node-');
    const canary = 'canary-env-key-77319204';
    const result = await runProcess(
      [process.execPath, '--no-env-file', CLI_ENTRY, 'status', '--brief', '--json'],
      emptyHome,
      {
        environment: {
          HOME: emptyHome,
          PATH: '/usr/local/bin:/usr/bin:/bin',
          DEVKIT_NODE_ROOT: nodeRoot,
          HTTP_PROXY: 'http://127.0.0.1:1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          API_KEY: canary,
        },
        exact: true,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith('\n')).toBe(true);
    expect(result.stdout.trimEnd()).not.toContain('\n');
    expect(result.stdout).not.toContain(canary);
    expect(result.stderr).not.toContain(canary);
    const parsed = ProductBriefStatusSchema.parse(JSON.parse(result.stdout));
    expect(parsed).toEqual({
      tool: 'stitchdevkit',
      version: packageMetadata.version,
      daemonVersion: null,
      configured: false,
      daemonState: 'unconfigured',
      update: null,
      build: { kind: 'development' },
    });
  });
});
