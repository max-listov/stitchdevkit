import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEVKIT_REPOSITORY } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import type { HostAppsCatalog } from '../src/host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { declareInstalledNodeUnits } from '../src/host-apps/unit-declaration.ts';
import { runNodeUnitDeclare } from '../src/node/unit-declare-cli.ts';
import {
  createDpkgPackageOwner,
  createMacosSystemJob,
} from '../src/runtime/driver/platform-ownership.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { attributeRuntimeTarget } from '../src/runtime/target/attribution.ts';
import {
  type NodeUnitDeclaration,
  nodeUnitDeclarationFile,
  readNodeUnitDeclarations,
  writeNodeUnitDeclaration,
} from '../src/runtime/target/unit-declarations.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const tempRoot = temporaryRoots();

async function temporaryRoot(): Promise<string> {
  const root = await tempRoot('devkit-unit-ownership-');
  return root;
}

const emptyCatalog: HostAppsCatalog = {
  schema: 'host-apps-catalog/v1',
  revision: 0,
  deployments: [],
};
const unit = (name: string): Extract<RuntimeTarget, { kind: 'systemd' }> => ({
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: name,
});
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-product',
  deploymentId: 'primary',
  environment: 'production',
};
const declaration = (
  repositoryId: string,
  units: NodeUnitDeclaration['units'],
): NodeUnitDeclaration => ({
  schema: 'node-unit-declaration/v1',
  repositoryId,
  identity,
  units,
});

/*
 * What the package database answers on an Ubuntu node, measured: `/usr/lib/...` for
 * a package that shipped that spelling, `/lib/...` for one that shipped the old one,
 * nothing at all for a file a person wrote there.
 */
const dpkg = hostCommandStub(async ({ command, args }) => {
  if (command.endsWith('dpkg-query')) {
    const known: Record<string, string> = {
      '/usr/lib/systemd/system/ssh.service': 'openssh-server',
      '/lib/systemd/system/dmesg.service': 'rsyslog',
      '/usr/lib/systemd/system/getty@.service': 'systemd',
    };
    const lines = args
      .filter((arg) => arg.startsWith('/'))
      .flatMap((file) => (known[file] ? [`${known[file]}: ${file}`] : []));
    return { exitCode: 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
  }
  if (args.includes('list-units'))
    return {
      exitCode: 0,
      stdout: [
        'ssh.service loaded active running OpenBSD Secure Shell server',
        'dmesg.service loaded inactive dead Save initial kernel messages',
        'getty@tty1.service loaded active running Getty on tty1',
        'handmade.service loaded active running Put here by a person',
        'example-tunnel@egress.service loaded active running A product tunnel',
        'absent-dependency.service not-found inactive dead absent-dependency.service',
        'deleted-but-failed.service not-found failed failed deleted-but-failed.service',
      ].join('\n'),
      stderr: '',
    };
  if (args.includes('show'))
    return {
      exitCode: 0,
      stdout: [
        'Id=ssh.service\nFragmentPath=/usr/lib/systemd/system/ssh.service',
        'Id=dmesg.service\nFragmentPath=/usr/lib/systemd/system/dmesg.service',
        'Id=getty@tty1.service\nFragmentPath=/usr/lib/systemd/system/getty@.service',
        'Id=handmade.service\nFragmentPath=/usr/lib/systemd/system/handmade.service',
        'Id=example-tunnel@egress.service\nFragmentPath=/etc/systemd/system/example-tunnel@.service',
      ].join('\n\n'),
      stderr: '',
    };
  throw new Error(`unexpected command ${command} ${args.join(' ')}`);
});

async function listing() {
  const adapter = createSystemdRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'boot',
    command: dpkg,
    packageOwner: createDpkgPackageOwner({
      command: dpkg,
      libIsUsrLib: async () => true,
    }),
  });
  const listed = await adapter.listObserved?.({ signal: new AbortController().signal });
  if (listed?.status !== 'listed') throw new Error('the systemd driver did not list');
  return new Map(listed.targets.map((sighting) => [sighting.identity, sighting]));
}

describe('a unit the operating system installed', () => {
  test('is the platform, with the package that installed its file', async () => {
    const sightings = await listing();
    const attribute = (name: string) => {
      const sighting = sightings.get(name);
      if (!sighting) throw new Error(`${name} was not listed`);
      return attributeRuntimeTarget({
        target: sighting.target,
        definitions: [],
        catalog: emptyCatalog,
        sighting,
      });
    };
    expect(attribute('ssh.service')).toMatchObject({
      status: 'platform',
      product: null,
      platform: {
        evidence: 'dpkg-package',
        packages: ['openssh-server'],
        path: '/usr/lib/systemd/system/ssh.service',
      },
    });
    /* Recorded under `/lib`, loaded from `/usr/lib`: one file, and the package's. */
    expect(attribute('dmesg.service').platform?.packages).toEqual(['rsyslog']);
    /* A template instance is the template's file. */
    expect(attribute('getty@tty1.service').platform?.packages).toEqual(['systemd']);
    /* In a system directory, named like the platform, and nobody's package. */
    expect(attribute('handmade.service')).toMatchObject({
      status: 'unknown',
      product: null,
    });
    expect(attribute('handmade.service').platform).toBeUndefined();
  });

  test('a name with nothing installed behind it is not a target', async () => {
    const sightings = await listing();
    expect(sightings.has('absent-dependency.service')).toBe(false);
    expect(sightings.get('deleted-but-failed.service')?.status).toBe('stopped');
  });

  test('a product that declared a unit keeps it, wherever the file lies', async () => {
    const sighting = (await listing()).get('ssh.service');
    if (!sighting) throw new Error('ssh.service was not listed');
    const attribution = attributeRuntimeTarget({
      target: sighting.target,
      definitions: [],
      catalog: {
        ...emptyCatalog,
        revision: 3,
        deployments: [
          {
            identity,
            repositoryId: 'example/product',
            runtimeRoot: '/srv/example',
            targets: [
              {
                id: 'shell',
                kind: 'systemd',
                unit: 'ssh.service',
                lifecycle: 'continuous',
                criticality: 'non-critical',
                probes: [],
                resourceBudget: { memoryMb: 64, cpuPercent: 10 },
              },
            ],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-09-28T12:00:00.000Z',
          },
        ],
      },
      sighting,
    });
    expect(attribution.status).toBe('declared');
    expect(attribution.product?.repositoryId).toBe('example/product');
    expect(attribution.platform).toBeUndefined();
  });

  test('the package question is asked once, and a bad answer costs only the evidence', async () => {
    const calls: string[][] = [];
    const owner = createDpkgPackageOwner({
      command: hostCommandStub(async ({ args }) => {
        calls.push(args);
        return {
          exitCode: 2,
          stdout: 'openssh-server: /usr/lib/x.service\n',
          stderr: 'broken',
        };
      }),
      libIsUsrLib: async () => false,
    });
    const owners = await owner(
      ['/usr/lib/x.service', '/usr/lib/y.service', '/usr/lib/[glob].service'],
      new AbortController().signal,
    );
    expect(owners.size).toBe(0);
    expect(calls).toHaveLength(1);
    /* A path that dpkg would read as a pattern is not asked. */
    expect(calls[0]).toEqual(['-S', '--', '/usr/lib/x.service', '/usr/lib/y.service']);
  });

  test('a launchd job is the platform only when the sealed volume defines it', async () => {
    const root = await temporaryRoot();
    await mkdir(path.join(root, 'LaunchDaemons'), { recursive: true });
    await writeFile(
      path.join(root, 'LaunchDaemons/com.example.os-job.plist'),
      '<plist/>',
    );
    const systemJob = createMacosSystemJob({ systemRoot: root });
    expect(await systemJob('com.example.os-job')).toEqual({
      evidence: 'macos-system-volume',
      packages: [],
      path: path.join(root, 'LaunchDaemons/com.example.os-job.plist'),
    });
    expect(await systemJob('com.apple.defined-elsewhere')).toBeNull();
    expect(await systemJob('../escape')).toBeNull();
  });
});

describe('a product installer declares its own units', () => {
  test('declared, by exact unit and by template, with installation provenance', async () => {
    const stateRoot = await temporaryRoot();
    await writeNodeUnitDeclaration(
      stateRoot,
      declaration('example/tunnel', [
        { target: unit('example-tunnel@.service'), role: 'egress' },
        { target: unit('example-backup.service'), role: 'backup' },
      ]),
    );
    const { declarations } = await readNodeUnitDeclarations(stateRoot);
    const attribute = (name: string, platform?: boolean) =>
      attributeRuntimeTarget({
        target: unit(name),
        definitions: [],
        catalog: emptyCatalog,
        unitDeclarations: declarations,
        ...(platform
          ? {
              sighting: {
                identity: name,
                platform: {
                  evidence: 'dpkg-package',
                  packages: ['x'],
                  path: '/usr/lib/x',
                },
              },
            }
          : {}),
      });
    expect(attribute('example-tunnel@egress.service')).toMatchObject({
      status: 'declared',
      product: { repositoryId: 'example/tunnel', role: 'egress', releaseSha: null },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'unit:example/tunnel/egress',
          revision: null,
        },
      ],
    });
    /* A oneshot has no desired state and needs none to be somebody's. */
    expect(attribute('example-backup.service', true).status).toBe('declared');
    expect(attribute('example-unrelated.service').status).toBe('unknown');
  });

  test('a PM2 process is declared by manager, name and directory, not by its id', async () => {
    const stateRoot = await temporaryRoot();
    await writeNodeUnitDeclaration(
      stateRoot,
      declaration('example/stand', [
        {
          process: {
            manager: 'pm2',
            managerScope: '/root/.pm2',
            osUid: 0,
            name: 'example-backend-dev',
            workingDirectory: '/srv/example',
          },
          role: 'backend-dev',
        },
      ]),
    );
    const { declarations } = await readNodeUnitDeclarations(stateRoot);
    const attribute = (
      pmId: number,
      sighting: { identity: string; workingDirectory?: string },
      managerScope = '/root/.pm2',
    ) =>
      attributeRuntimeTarget({
        target: { kind: 'pm2', managerScope, osUid: 0, pmId },
        definitions: [],
        catalog: emptyCatalog,
        unitDeclarations: declarations,
        sighting,
      });
    const own = { identity: 'example-backend-dev', workingDirectory: '/srv/example' };
    expect(attribute(5, own)).toMatchObject({
      status: 'declared',
      product: { repositoryId: 'example/stand', role: 'backend-dev' },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'process:example/stand/backend-dev',
        },
      ],
    });
    /* `pm2 delete` and `pm2 start` give it a new id; it is still the same process. */
    expect(attribute(17, own).status).toBe('declared');
    expect(
      attribute(5, { ...own, workingDirectory: '/srv/example/packages/backend' }).status,
    ).toBe('declared');
    /* The same name from another checkout, another PM2_HOME, or no directory at all. */
    expect(attribute(5, { ...own, workingDirectory: '/srv/example-other' }).status).toBe(
      'unknown',
    );
    expect(attribute(5, own, '/srv/other/.pm2').status).toBe('unknown');
    expect(attribute(5, { identity: own.identity }).status).toBe('unknown');
    expect(attribute(5, { ...own, identity: 'example-frontend-dev' }).status).toBe(
      'unknown',
    );
  });

  test('two repositories claiming one unit are a conflict, not the first of them', async () => {
    const stateRoot = await temporaryRoot();
    for (const repositoryId of ['example/one', 'example/two'])
      await writeNodeUnitDeclaration(
        stateRoot,
        declaration(repositoryId, [{ target: unit('shared.service'), role: 'job' }]),
      );
    const { declarations } = await readNodeUnitDeclarations(stateRoot);
    expect(
      attributeRuntimeTarget({
        target: unit('shared.service'),
        definitions: [],
        catalog: emptyCatalog,
        unitDeclarations: declarations,
      }),
    ).toMatchObject({ status: 'conflict', product: null });
  });

  test('a damaged declaration is refused alone', async () => {
    const stateRoot = await temporaryRoot();
    await writeNodeUnitDeclaration(
      stateRoot,
      declaration('example/good', [{ target: unit('good.service'), role: 'job' }]),
    );
    await writeFile(nodeUnitDeclarationFile(stateRoot, 'broken'), '{');
    const read = await readNodeUnitDeclarations(stateRoot);
    expect(read.declarations.map((entry) => entry.repositoryId)).toEqual([
      'example/good',
    ]);
    expect(read.refused).toHaveLength(1);
  });

  test('the installer command checks, writes, survives and withdraws', async () => {
    const targetRoot = await temporaryRoot();
    const paths = hostAppsPlatformPaths({ targetRoot, platform: 'linux' });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify(
        HostAppsProfileSchema.parse({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'node-alpha',
          environment: 'production',
          stateRoot: paths.stateRoot,
        }),
      ),
    );
    const file = path.join(targetRoot, 'declaration.json');
    await writeFile(
      file,
      JSON.stringify(
        declaration('example/tunnel', [
          { target: unit('example-tunnel@.service'), role: 'egress' },
        ]),
      ),
    );
    const answers: string[] = [];
    const run = (args: string[]) =>
      runNodeUnitDeclare({
        args: [...args, '--format', 'json'],
        targetRoot,
        write: (value) => answers.push(JSON.parse(value).status),
      });
    await run(['--declaration', file, '--check']);
    expect(await readdir(paths.stateRoot).catch(() => [])).not.toContain(
      'unit-declarations',
    );
    await run(['--declaration', file]);
    expect((await readNodeUnitDeclarations(paths.stateRoot)).declarations).toHaveLength(
      1,
    );
    await run(['--remove', 'example/tunnel', '--check']);
    expect((await readNodeUnitDeclarations(paths.stateRoot)).declarations).toHaveLength(
      1,
    );
    await run(['--remove', 'example/tunnel']);
    await run(['--remove', 'example/tunnel']);
    expect((await readNodeUnitDeclarations(paths.stateRoot)).declarations).toHaveLength(
      0,
    );
    expect(answers).toEqual([
      'would-write',
      'written',
      'would-remove',
      'removed',
      'absent',
    ]);
  });

  test('the node surface declares exactly the units its install wrote', async () => {
    const stateRoot = await temporaryRoot();
    const linux: Parameters<typeof declareInstalledNodeUnits>[0] = {
      stateRoot,
      environment: 'production',
      platform: 'linux',
      uid: 0,
      bootUnit: '/etc/systemd/system/stitchdevkit-apps-reconcile.service',
      updateTimer: '/etc/systemd/system/stitchdevkit-apps-update.timer',
      readServiceUnit: '/etc/systemd/system/stitchdevkit-node-read.service',
    };
    expect(await declareInstalledNodeUnits(linux)).toEqual({
      status: 'declared',
      units: 3,
    });
    const [surface] = (await readNodeUnitDeclarations(stateRoot)).declarations;
    expect(surface?.repositoryId).toBe(DEVKIT_REPOSITORY);
    expect(
      surface?.units.map((entry) => ('target' in entry ? entry.target : null)),
    ).toContainEqual(unit('stitchdevkit-node-read.service'));
    /* The observer template is declared when its operator placed it on the node. */
    await declareInstalledNodeUnits({
      ...linux,
      publicationCandidateTemplate:
        '/etc/systemd/system/stitchdevkit-publication-candidate@.service',
    });
    const withObserver = (await readNodeUnitDeclarations(stateRoot)).declarations[0];
    expect(
      attributeRuntimeTarget({
        target: unit('stitchdevkit-publication-candidate@stitchkit-stable.service'),
        definitions: [],
        catalog: emptyCatalog,
        unitDeclarations: withObserver ? [withObserver] : [],
      }),
    ).toMatchObject({
      status: 'declared',
      product: { repositoryId: DEVKIT_REPOSITORY, role: 'publication-candidate' },
    });
    expect(
      await declareInstalledNodeUnits({
        ...linux,
        bootUnit: null,
        updateTimer: null,
        readServiceUnit: null,
      }),
    ).toEqual({ status: 'withdrawn' });
    expect((await readNodeUnitDeclarations(stateRoot)).declarations).toHaveLength(0);
    await declareInstalledNodeUnits({ ...linux, platform: 'darwin', uid: 501 });
    expect(
      (await readNodeUnitDeclarations(stateRoot)).declarations[0]?.units.map((entry) =>
        'target' in entry ? entry.target : null,
      )[0],
    ).toEqual({
      kind: 'launchd',
      domain: 'gui',
      osUid: 501,
      label: 'com.stitchdevkit.runtime-owner',
    });
  });
});
