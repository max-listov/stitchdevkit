import { describe, expect, test } from 'bun:test';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { HostAppsCatalog } from '../src/host-apps/contract.ts';
import { createContainerRuntimeAdapter } from '../src/runtime/driver/container-driver.ts';
import { createDpkgPackageOwner } from '../src/runtime/driver/platform-ownership.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { attributeRuntimeTarget } from '../src/runtime/target/attribution.ts';
import type {
  ObservedTargetSighting,
  RuntimeObservingAdapter,
} from '../src/runtime/target/observed-targets.ts';
import {
  type NodeUnitDeclaration,
  NodeUnitDeclarationSchema,
} from '../src/runtime/target/unit-declarations.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const emptyCatalog: HostAppsCatalog = {
  schema: 'host-apps-catalog/v1',
  revision: 0,
  deployments: [],
};
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-product',
  deploymentId: 'primary',
  environment: 'production',
};
const signal = new AbortController().signal;

const exec = (program: string, argv: string) =>
  `{ path=${program} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;

/*
 * What systemd and dpkg answer on an Ubuntu node, measured: a netplan generator
 * unit under `/run/systemd/system` whose file no package ships and whose program
 * netplan does.
 */
const host = hostCommandStub(async ({ command, args }) => {
  if (command.endsWith('dpkg-query')) {
    const known: Record<string, string> = {
      '/usr/sbin/netplan': 'netplan.io',
      '/usr/bin/bash': 'bash',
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
        'netplan-ovs-cleanup.service loaded inactive dead OpenVSwitch configuration for cleanup',
        'runtime-script.service loaded active running Written by hand for this boot',
        'run-u42.service loaded active running A command wrapped by systemd-run',
      ].join('\n'),
      stderr: '',
    };
  if (args.includes('show'))
    return {
      exitCode: 0,
      stdout: [
        [
          'Id=netplan-ovs-cleanup.service',
          'FragmentPath=/run/systemd/system/netplan-ovs-cleanup.service',
          'PIDFile=',
          `ExecStart=${exec('/usr/sbin/netplan', '/usr/sbin/netplan apply --only-ovs-cleanup')}`,
          'ExecStop=',
        ].join('\n'),
        [
          'Id=runtime-script.service',
          'FragmentPath=/run/systemd/system/runtime-script.service',
          `ExecStart=${exec('/usr/bin/bash', '/usr/bin/bash /srv/example/run.sh')}`,
        ].join('\n'),
        [
          'Id=run-u42.service',
          'FragmentPath=/run/systemd/transient/run-u42.service',
          `ExecStart=${exec('/usr/sbin/netplan', '/usr/sbin/netplan status')}`,
        ].join('\n'),
      ].join('\n\n'),
      stderr: '',
    };
  throw new Error(`unexpected command ${command} ${args.join(' ')}`);
});

async function listed(
  adapter: RuntimeObservingAdapter,
): Promise<Map<string, ObservedTargetSighting>> {
  const listing = await adapter.listObserved?.({ signal });
  if (listing?.status !== 'listed') throw new Error('the driver did not list');
  return new Map(listing.targets.map((sighting) => [sighting.identity, sighting]));
}

function attribute(
  sighting: ObservedTargetSighting | undefined,
  unitDeclarations: readonly NodeUnitDeclaration[] = [],
) {
  if (!sighting) throw new Error('the target was not listed');
  return attributeRuntimeTarget({
    target: sighting.target,
    definitions: [],
    catalog: emptyCatalog,
    sighting,
    unitDeclarations,
  });
}

describe('a unit written at boot', () => {
  const systemd = () =>
    listed(
      createSystemdRuntimeAdapter({
        nodeId: 'node-alpha',
        bootId: async () => 'boot',
        command: host,
        packageOwner: createDpkgPackageOwner({
          command: host,
          libIsUsrLib: async () => true,
        }),
      }),
    );

  test('a generator unit that runs only packaged programs is the platform', async () => {
    expect(attribute((await systemd()).get('netplan-ovs-cleanup.service'))).toEqual({
      status: 'platform',
      product: null,
      platform: {
        evidence: 'dpkg-runtime-unit',
        packages: ['netplan.io'],
        path: '/run/systemd/system/netplan-ovs-cleanup.service',
      },
      provenance: [],
    });
  });

  test('a runtime unit that runs a script nobody packaged is somebody’s', async () => {
    const sightings = await systemd();
    /* bash is packaged; the script it is handed is not, and the script is the work. */
    expect(attribute(sightings.get('runtime-script.service')).status).toBe('unknown');
    /* systemd-run wraps a caller's command, whatever program it names. */
    expect(attribute(sightings.get('run-u42.service')).status).toBe('unknown');
  });
});

describe('a container is declared by what survives its recreation', () => {
  const containerId = (digit: string) => digit.repeat(64);
  const docker = hostCommandStub(async ({ args }) => ({
    exitCode: 0,
    stderr: '',
    stdout: [
      `${containerId('a')}\texample-api\trunning\texample/api:1\t/srv/example\tapi`,
      `${containerId('b')}\texample-worker\trunning\texample/api:1\t/srv/example/deploy\tworker`,
      `${containerId('c')}\tstandalone\trunning\tvendor/tool:2\t\t`,
      `${containerId('d')}\tcopy-api\trunning\texample/api:1\t/srv/example-other\tapi`,
      /* Only the listing is asked in these tests; an `inspect` would be a surprise. */
      ...(args.includes('ps') ? [] : ['unexpected']),
    ].join('\n'),
  }));
  const containers = () =>
    listed(
      createContainerRuntimeAdapter({
        nodeId: 'node-alpha',
        bootId: async () => 'boot',
        command: docker,
        enumerate: { engines: ['docker'] },
      }),
    );
  const declared = (units: NodeUnitDeclaration['units']): NodeUnitDeclaration[] => [
    NodeUnitDeclarationSchema.parse({
      schema: 'node-unit-declaration/v1',
      repositoryId: 'example/stack',
      identity,
      units,
    }),
  ];

  test('the listing carries the compose project, and only when there is one', async () => {
    const sightings = await containers();
    expect(sightings.get('example-api')?.compose).toEqual({
      workingDirectory: '/srv/example',
      service: 'api',
    });
    expect(sightings.get('standalone')?.compose).toBeUndefined();
  });

  test('by compose project directory, at or below it, and by service', async () => {
    const sightings = await containers();
    const byProject = declared([
      {
        container: {
          engine: 'docker',
          managerScope: 'default',
          compose: { workingDirectory: '/srv/example' },
        },
        role: 'stack',
      },
    ]);
    expect(attribute(sightings.get('example-api'), byProject)).toMatchObject({
      status: 'declared',
      product: { repositoryId: 'example/stack', role: 'stack' },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'container:example/stack/stack',
          revision: null,
        },
      ],
    });
    expect(attribute(sightings.get('example-worker'), byProject).status).toBe('declared');
    /* A sibling directory that merely starts with the same letters is another project. */
    expect(attribute(sightings.get('copy-api'), byProject).status).toBe('unknown');
    expect(attribute(sightings.get('standalone'), byProject).status).toBe('unknown');
    const byService = declared([
      {
        container: {
          engine: 'docker',
          managerScope: 'default',
          compose: { workingDirectory: '/srv/example', service: 'api' },
        },
        role: 'api',
      },
    ]);
    expect(attribute(sightings.get('example-api'), byService).status).toBe('declared');
    expect(attribute(sightings.get('example-worker'), byService).status).toBe('unknown');
  });

  test('by name, for a container started without compose', async () => {
    const sightings = await containers();
    const byName = declared([
      {
        container: { engine: 'docker', managerScope: 'default', name: 'standalone' },
        role: 'tool',
      },
    ]);
    expect(attribute(sightings.get('standalone'), byName).status).toBe('declared');
    expect(attribute(sightings.get('example-api'), byName).status).toBe('unknown');
    /* The same name under another engine scope is another engine's container. */
    const elsewhere = declared([
      {
        container: { engine: 'docker', managerScope: 'remote', name: 'standalone' },
        role: 'tool',
      },
    ]);
    expect(attribute(sightings.get('standalone'), elsewhere).status).toBe('unknown');
    /* Name and project together must both hold. */
    const both = declared([
      {
        container: {
          engine: 'docker',
          managerScope: 'default',
          name: 'standalone',
          compose: { workingDirectory: '/srv/example' },
        },
        role: 'tool',
      },
    ]);
    expect(attribute(sightings.get('standalone'), both).status).toBe('unknown');
  });

  test('an engine alone names every container on it, and is refused', () => {
    const refused = NodeUnitDeclarationSchema.safeParse({
      schema: 'node-unit-declaration/v1',
      repositoryId: 'example/stack',
      identity,
      units: [{ container: { engine: 'docker', managerScope: 'default' }, role: 'all' }],
    });
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain('an engine alone');
  });
});
