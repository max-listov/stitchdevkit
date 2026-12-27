import { expect, test } from 'bun:test';
import { chmod, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { defineApp, telegramBot } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { bindReleaseProject } from '../src/contract/project.ts';
import {
  adoptDeploymentAccess,
  deploymentBarrier,
  releaseUnitGroup,
  restoreDeploymentAccess,
} from '../src/engine/deployment-access.ts';

/*
 * Who may enter a deployment: the group its units run as, read from the unit files its releases
 * carry, given to the four directories every unit crosses, and given back when an activation fails.
 */

const roots = temporaryRoots();

const OWNERS: Record<string, number> = { nogroup: 65534, users: 100, root: 0 };
const resolveOwner = async (_user: string, group: string) => {
  const gid = OWNERS[group];
  if (gid === undefined) throw new Error(`unknown group ${group}`);
  return { uid: 1, gid };
};

async function releaseWithUnits(
  root: string,
  units: Record<string, string>,
): Promise<string> {
  const releaseRoot = path.join(root, `release-${crypto.randomUUID().slice(0, 8)}`);
  await mkdirExactMode(path.join(releaseRoot, '.release/systemd'), {
    mode: 0o755,
    recursive: true,
  });
  for (const [unit, contents] of Object.entries(units))
    await writeFileExactMode(path.join(releaseRoot, '.release/systemd', unit), contents, {
      mode: 0o644,
    });
  return releaseRoot;
}

const service = (user: string, group: string) =>
  `[Unit]\nDescription=probe\n\n[Service]\nUser=${user}\nGroup=${group}\nExecStart=/bin/true\n`;

test("a deployment admits the group its release's units run as, root units admitting root alone", async () => {
  const root = await roots('deployment-access-');
  const releaseRoot = await releaseWithUnits(root, {
    'a.service': service('nobody', 'nogroup'),
    'b.service': service('root', 'root'),
  });
  expect(
    await releaseUnitGroup({
      units: [
        { unit: 'a.service', releaseRoot },
        { unit: 'b.service', releaseRoot },
      ],
      resolveOwner,
    }),
  ).toBe(65534);
  expect(
    await releaseUnitGroup({ units: [{ unit: 'b.service', releaseRoot }], resolveOwner }),
  ).toBe(0);
});

test('units of one deployment under two groups, or a unit naming no account, are refused', async () => {
  const root = await roots('deployment-access-');
  const releaseRoot = await releaseWithUnits(root, {
    'a.service': service('nobody', 'nogroup'),
    'b.service': service('nobody', 'users'),
    'c.service': '[Service]\nExecStart=/bin/true\n',
  });
  await expect(
    releaseUnitGroup({
      units: [
        { unit: 'a.service', releaseRoot },
        { unit: 'b.service', releaseRoot },
      ],
      resolveOwner,
    }),
  ).rejects.toThrow(
    'release-unit-groups-diverge: the units of this release run as groups nogroup, users',
  );
  await expect(
    releaseUnitGroup({ units: [{ unit: 'c.service', releaseRoot }], resolveOwner }),
  ).rejects.toThrow('release-unit-account-missing: c.service');
});

test('the barrier takes the group and the closed mode, skips what is not made yet, and is given back as it was', async () => {
  const runtimeRoot = path.join(await roots('deployment-access-'), 'app');
  const [rootDir, state] = deploymentBarrier(runtimeRoot);
  if (!rootDir || !state) throw new Error('the barrier names its directories');
  await mkdir(state, { recursive: true });
  await chmod(rootDir, 0o750);
  await chmod(state, 0o755);
  const gid = process.getgid?.() ?? 0;

  const previous = await adoptDeploymentAccess(runtimeRoot, gid, []);
  /* `state/runtime` and `state/runtime/releases` do not exist yet: left to whoever makes them. */
  expect(previous.map((record) => record.path)).toEqual([rootDir, state]);
  for (const directory of [rootDir, state]) {
    /* The documented barrier: owner all, group across, others nothing. */
    expect((await stat(directory)).mode & 0o7777).toBe(0o710);
    expect((await stat(directory)).gid).toBe(gid);
  }

  await restoreDeploymentAccess(previous);
  expect((await stat(rootDir)).mode & 0o7777).toBe(0o750);
  expect((await stat(state)).mode & 0o7777).toBe(0o755);
});

/** The named entries of a directory's ACL, as `getfacl` prints them by name. */
async function namedEntries(directory: string): Promise<string[]> {
  const listed = await requireProcess(
    ['getfacl', '--omit-header', '--absolute-names', '--', directory],
    '/',
  );
  return listed
    .split('\n')
    .filter((line) => /^(user|group):[^:]+:/.test(line))
    .sort();
}

test('a reader is let across the runtime root alone, replaces the readers before it, and is taken back with the barrier', async () => {
  const runtimeRoot = path.join(await roots('deployment-readers-'), 'app');
  const [rootDir, state] = deploymentBarrier(runtimeRoot);
  if (!rootDir || !state) throw new Error('the barrier names its directories');
  await mkdir(state, { recursive: true });
  const gid = process.getgid?.() ?? 0;
  /* A reader an earlier release named, which this one does not. */
  await requireProcess(['setfacl', '--modify', 'group:nogroup:--x', '--', rootDir], '/');

  const previous = await adoptDeploymentAccess(runtimeRoot, gid, [
    { user: 'daemon' },
    { group: 'nogroup' },
  ]);
  expect(await namedEntries(rootDir)).toEqual(['group:nogroup:--x', 'user:daemon:--x']);
  /* `state` is not the reader's: it stays without an entry for it. */
  expect(await namedEntries(state)).toEqual([]);
  expect((await stat(rootDir)).mode & 0o7777).toBe(0o710);

  const next = await adoptDeploymentAccess(runtimeRoot, gid, [{ user: 'daemon' }]);
  expect(await namedEntries(rootDir)).toEqual(['user:daemon:--x']);
  await restoreDeploymentAccess(next);
  expect(await namedEntries(rootDir)).toEqual(['group:nogroup:--x', 'user:daemon:--x']);
  await restoreDeploymentAccess(previous);
  expect(await namedEntries(rootDir)).toEqual(['group:nogroup:--x']);

  await expect(
    adoptDeploymentAccess(runtimeRoot, gid, [{ user: 'devkit-no-such-account' }]),
  ).rejects.toThrow("deployment-readers-acl-failed: admitting the deployment's readers");
});

test('stateReaders grants --x traversal on runtimeRoot and state while keeping state/runtime closed and reversible', async () => {
  const runtimeRoot = path.join(await roots('deployment-state-readers-'), 'app');
  const [rootDir, state, stateRuntime, stateReleases] = deploymentBarrier(runtimeRoot);
  if (!rootDir || !state || !stateRuntime || !stateReleases) {
    throw new Error('the barrier names its four directories');
  }
  await mkdir(stateReleases, { recursive: true });
  const gid = process.getgid?.() ?? 0;

  /* Positive control: state traversal lets the reader cross root and state, never state/runtime. */
  const withState = await adoptDeploymentAccess(runtimeRoot, gid, [{ user: 'daemon' }], {
    stateReaders: [{ user: 'daemon' }],
  });
  expect(await namedEntries(rootDir)).toEqual(['user:daemon:--x']);
  expect(await namedEntries(state)).toEqual(['user:daemon:--x']);
  expect(await namedEntries(stateRuntime)).toEqual([]);
  expect(await namedEntries(stateReleases)).toEqual([]);
  expect((await stat(state)).mode & 0o7777).toBe(0o710);

  /* Next release dropping state traversal clears the stale ACL on state; rollback restores it. */
  const withoutState = await adoptDeploymentAccess(runtimeRoot, gid, [
    { user: 'daemon' },
  ]);
  expect(await namedEntries(rootDir)).toEqual(['user:daemon:--x']);
  expect(await namedEntries(state)).toEqual([]);
  await restoreDeploymentAccess(withoutState);
  expect(await namedEntries(state)).toEqual(['user:daemon:--x']);

  /* Full rollback to the initial pre-ACL state clears both root and state. */
  await restoreDeploymentAccess(withState);
  expect(await namedEntries(rootDir)).toEqual([]);
  expect(await namedEntries(state)).toEqual([]);
});

test('defineApp runtime.webServerTraversal flows into bindReleaseProject and fails closed without node.webServer', async () => {
  const projectRoot = await roots('define-app-web-traversal-');
  await writeFileExactMode(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'sample-bot',
      scripts: { check: 'true', test: 'true', build: 'true' },
    }),
    { mode: 0o644 },
  );
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await writeFileExactMode(path.join(projectRoot, 'src', 'index.ts'), 'export {};\n', {
    mode: 0o644,
  });

  const baseFacts = {
    repositoryRoot: path.join(projectRoot, 'repo.git'),
    runtimeRoot: path.join(projectRoot, 'runtime'),
    environmentFile: path.join(projectRoot, 'runtime.env'),
    productReleaseRegistryFile: path.join(projectRoot, 'product-releases.json'),
  };

  /* Default (omitted): non-static app asks for no deploymentReaders. */
  const plainApp = defineApp({
    id: 'sample-bot',
    roles: {
      bot: telegramBot({
        apiRoot: 'https://api.telegram.org',
        entry: 'dist/index.js',
      }),
    },
    runtime: { user: 'root' },
  });
  const plainExpanded = await expandApp(plainApp, projectRoot);
  const plainBound = bindReleaseProject(plainExpanded.project, {
    ...baseFacts,
    webServer: { user: 'daemon' },
  });
  expect(plainBound.webServerTraversal).toBeUndefined();
  expect(plainBound.deploymentReaders).toEqual([]);

  /* Positive controls: 'runtime-root' and 'state' both bind node.webServer and preserve scope. */
  const scopes: readonly ('runtime-root' | 'state')[] = ['runtime-root', 'state'];
  for (const scope of scopes) {
    const app = defineApp({
      id: 'sample-bot',
      roles: {
        bot: telegramBot({
          apiRoot: 'https://api.telegram.org',
          entry: 'dist/index.js',
        }),
      },
      runtime: { user: 'root', webServerTraversal: scope },
    });
    const expanded = await expandApp(app, projectRoot);
    const bound = bindReleaseProject(expanded.project, {
      ...baseFacts,
      webServer: { user: 'daemon' },
    });
    expect(bound.webServerTraversal).toBe(scope);
    expect(bound.deploymentReaders).toEqual([{ user: 'daemon' }]);

    /* Negative control: missing node.webServer refuses fail-closed with deployment-readers-missing. */
    expect(() => bindReleaseProject(expanded.project, baseFacts)).toThrow(
      'deployment-readers-missing',
    );
    expect(() => bindReleaseProject(expanded.project, baseFacts)).toThrow(
      `webServerTraversal: '${scope}'`,
    );
  }
});
