import { describe, expect, test } from 'bun:test';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { HostAppsCatalog } from '../src/host-apps/contract.ts';
import { createDpkgPackageOwner } from '../src/runtime/driver/platform-ownership.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import {
  type NodeThirdPartyDeclaration,
  NodeThirdPartyDeclarationSchema,
} from '../src/runtime/driver/third-party.ts';
import { attributeRuntimeTarget } from '../src/runtime/target/attribution.ts';
import {
  createObservedTargetRegistry,
  listObservedTargets,
  type ObservedTargetSighting,
  type RuntimeObservingAdapter,
} from '../src/runtime/target/observed-targets.ts';
import { NodeUnitDeclarationSchema } from '../src/runtime/target/unit-declarations.ts';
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

async function listed(
  adapter: RuntimeObservingAdapter,
): Promise<Map<string, ObservedTargetSighting>> {
  const listing = await adapter.listObserved?.({ signal });
  if (listing?.status !== 'listed') throw new Error('the driver did not list');
  return new Map(listing.targets.map((sighting) => [sighting.identity, sighting]));
}

describe('a transient systemd-run unit is declared by prefix and boundary, never by a bare name', () => {
  const transientHost = hostCommandStub(async ({ command, args }) => {
    if (command.endsWith('dpkg-query')) {
      const known: Record<string, string> = {
        '/usr/bin/node': 'nodejs',
        '/usr/sbin/netplan': 'netplan.io',
        '/usr/lib/systemd/system/packaged.service': 'example-pkg',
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
          'editor-lsp-0-1001.service loaded active running Direct native LSP binary',
          'editor-lsp-0-1002.service loaded active running Packaged node running extension script',
          'editor-lsp-0-1003.service loaded active running Bundled node inside programRoot',
          'editor-lsp-0-1004.service loaded active running Packaged node with short argv0 and valid script',
          'editor-lsp-0-persistent.service loaded active running Persistent lookalike unit',
          'editor-lsp-0-wrong-slice.service loaded active running Transient in system.slice',
          'editor-lsp-0-rogue-sh.service loaded active running Unpackaged interpreter spoof',
          'editor-lsp-0-argv0-spoof.service loaded active running Custom argv0 hiding external script',
          'editor-lsp-0-relative-bin.service loaded active running Non-absolute executable name',
          'editor-lsp-0-exec-cond.service loaded active running Hidden ExecCondition outside root',
          'editor-lsp-0-unparsed.service loaded active running Malformed ExecStartPost entry',
          'editor-lsp-0-sibling.service loaded active running Sibling directory prefix trick',
          'other-task-99.service loaded active running Unrelated transient in same slice',
          'broken-generator.service loaded active running Generator unit with malformed ExecStartPost',
          'packaged.service loaded active running Packaged unit with unusual ExecStartPost',
        ].join('\n'),
        stderr: '',
      };
    if (args.includes('show')) {
      if (
        args.includes(
          '--property=ActiveState,InvocationID,MainPID,ExecMainStartTimestamp,ActiveEnterTimestamp',
        )
      )
        return {
          exitCode: 0,
          stdout: [
            'ActiveState=active',
            'InvocationID=inv-1',
            'MainPID=1001',
            'ExecMainStartTimestamp=Fri 2026-11-27 00:00:00 UTC',
            'ActiveEnterTimestamp=Fri 2026-11-27 00:00:00 UTC',
          ].join('\n'),
          stderr: '',
        };
      return {
        exitCode: 0,
        stdout: [
          [
            'Id=editor-lsp-0-1001.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-1001.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace/project',
            `ExecStart=${exec('/opt/editor/extensions/ts-1/lib/tsc', '/opt/editor/extensions/ts-1/lib/tsc --lsp --stdio')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-1002.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-1002.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/usr/bin/node', '/usr/bin/node /opt/editor/extensions/ts-1/server.js --stdio')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-1003.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-1003.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/opt/editor/extensions/runtime/node', '/opt/editor/extensions/runtime/node /opt/editor/extensions/ts-1/server.js')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-1004.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-1004.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/usr/bin/node', 'node /opt/editor/extensions/ts-1/server.js --stdio')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-persistent.service',
            'FragmentPath=/etc/systemd/system/editor-lsp-0-persistent.service',
            'Transient=no',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/opt/editor/extensions/ts-1/lib/tsc', '/opt/editor/extensions/ts-1/lib/tsc --lsp')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-wrong-slice.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-wrong-slice.service',
            'Transient=yes',
            'Slice=system.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/opt/editor/extensions/ts-1/lib/tsc', '/opt/editor/extensions/ts-1/lib/tsc --lsp')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-rogue-sh.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-rogue-sh.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/tmp/rogue/sh', '/tmp/rogue/sh /opt/editor/extensions/ts-1/decoy')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-argv0-spoof.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-argv0-spoof.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/usr/bin/node', '/opt/editor/extensions/ts-1/decoy /tmp/evil.js')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-relative-bin.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-relative-bin.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('find', 'find /opt/editor/extensions')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-exec-cond.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-exec-cond.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecCondition=${exec('/tmp/untrusted/check', '/tmp/untrusted/check')}`,
            `ExecStart=${exec('/opt/editor/extensions/ts-1/lib/tsc', '/opt/editor/extensions/ts-1/lib/tsc --lsp')}`,
          ].join('\n'),
          [
            'Id=editor-lsp-0-unparsed.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-unparsed.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/opt/editor/extensions/ts-1/lib/tsc', '/opt/editor/extensions/ts-1/lib/tsc --lsp')}`,
            'ExecStartPost=unparseable-entry',
          ].join('\n'),
          [
            'Id=editor-lsp-0-sibling.service',
            'FragmentPath=/run/systemd/transient/editor-lsp-0-sibling.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace-other',
            `ExecStart=${exec('/opt/editor/extensions-other/lib/tsc', '/opt/editor/extensions-other/lib/tsc --lsp')}`,
          ].join('\n'),
          [
            'Id=other-task-99.service',
            'FragmentPath=/run/systemd/transient/other-task-99.service',
            'Transient=yes',
            'Slice=workloads.slice',
            'WorkingDirectory=/srv/workspace',
            `ExecStart=${exec('/tmp/runner/task', '/tmp/runner/task')}`,
          ].join('\n'),
          [
            'Id=broken-generator.service',
            'FragmentPath=/run/systemd/system/broken-generator.service',
            'Transient=no',
            `ExecStart=${exec('/usr/sbin/netplan', '/usr/sbin/netplan apply')}`,
            'ExecStartPost={ path=/tmp/broken }',
          ].join('\n'),
          [
            'Id=packaged.service',
            'FragmentPath=/usr/lib/systemd/system/packaged.service',
            'Transient=no',
            'ExecStartPost=unparseable-entry',
          ].join('\n'),
        ].join('\n\n'),
        stderr: '',
      };
    }
    throw new Error(`unexpected command ${command} ${args.join(' ')}`);
  });

  const adapter = () =>
    createSystemdRuntimeAdapter({
      nodeId: 'node-alpha',
      bootId: async () => 'boot',
      command: transientHost,
      packageOwner: createDpkgPackageOwner({
        command: transientHost,
        libIsUsrLib: async () => true,
      }),
    });

  const thirdPartyDeclaration: NodeThirdPartyDeclaration =
    NodeThirdPartyDeclarationSchema.parse({
      schema: 'node-third-party-declaration/v1',
      declaredBy: 'example/operator',
      software: [
        {
          vendor: 'Example Editor',
          product: 'typescript-lsp',
          units: [
            {
              transient: {
                kind: 'systemd',
                domain: 'system',
                osUid: null,
                unitPrefix: 'editor-lsp-',
                slice: 'workloads.slice',
                programRoot: '/opt/editor/extensions',
                workingDirectory: '/srv/workspace',
              },
            },
          ],
        },
      ],
    });

  test('attributes matching transient units and rejects persistent, rogue-interpreter, unparsed and out-of-boundary units', async () => {
    const sightings = await listed(adapter());
    const check = (name: string) => {
      const sighting = sightings.get(name);
      if (!sighting) throw new Error(`${name} was not listed`);
      return attributeRuntimeTarget({
        target: sighting.target,
        definitions: [],
        catalog: emptyCatalog,
        sighting,
        thirdPartyDeclarations: [thirdPartyDeclaration],
      });
    };

    expect(check('editor-lsp-0-1001.service')).toEqual({
      status: 'third-party',
      product: null,
      thirdParty: {
        evidence: 'operator-declaration',
        vendor: 'Example Editor',
        product: 'typescript-lsp',
        path: null,
        teamId: null,
        declaredBy: 'example/operator',
      },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'third-party:example/operator/Example Editor/typescript-lsp',
          revision: null,
        },
      ],
    });
    expect(check('editor-lsp-0-1002.service').status).toBe('third-party');
    expect(check('editor-lsp-0-1003.service').status).toBe('third-party');
    expect(check('editor-lsp-0-1004.service').status).toBe('third-party');

    expect(check('editor-lsp-0-persistent.service').status).toBe('unknown');
    expect(check('editor-lsp-0-wrong-slice.service').status).toBe('unknown');
    expect(check('editor-lsp-0-rogue-sh.service').status).toBe('unknown');
    expect(check('editor-lsp-0-argv0-spoof.service').status).toBe('unknown');
    expect(check('editor-lsp-0-relative-bin.service').status).toBe('unknown');
    expect(check('editor-lsp-0-exec-cond.service').status).toBe('unknown');
    expect(check('editor-lsp-0-unparsed.service').status).toBe('unknown');
    expect(sightings.get('editor-lsp-0-unparsed.service')?.transient?.programs).toEqual(
      [],
    );
    expect(check('editor-lsp-0-sibling.service').status).toBe('unknown');
    expect(check('other-task-99.service').status).toBe('unknown');
    expect(check('broken-generator.service').status).toBe('unknown');
    expect(check('packaged.service')).toMatchObject({
      status: 'platform',
      platform: { evidence: 'dpkg-package', packages: ['example-pkg'] },
    });
  });

  test('works for product declarations, detects conflicts, and never leaks transient metadata on ObservedTargetsPage', async () => {
    const sightings = await listed(adapter());
    const target = sightings.get('editor-lsp-0-1001.service');
    if (!target) throw new Error('editor-lsp-0-1001.service was not listed');
    const productA = NodeUnitDeclarationSchema.parse({
      schema: 'node-unit-declaration/v1',
      repositoryId: 'example/one',
      identity,
      units: [
        {
          transient: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unitPrefix: 'editor-lsp-',
            slice: 'workloads.slice',
          },
          role: 'lsp',
        },
      ],
    });
    const productB = NodeUnitDeclarationSchema.parse({
      schema: 'node-unit-declaration/v1',
      repositoryId: 'example/two',
      identity,
      units: [
        {
          transient: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unitPrefix: 'editor-lsp-',
            programRoot: '/opt/editor/extensions',
          },
          role: 'lsp',
        },
      ],
    });
    expect(
      attributeRuntimeTarget({
        target: target.target,
        definitions: [],
        catalog: emptyCatalog,
        sighting: target,
        unitDeclarations: [productA],
      }),
    ).toMatchObject({
      status: 'declared',
      product: { repositoryId: 'example/one', role: 'lsp' },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'transient:example/one/lsp',
          revision: null,
        },
      ],
    });
    expect(
      attributeRuntimeTarget({
        target: target.target,
        definitions: [],
        catalog: emptyCatalog,
        sighting: target,
        unitDeclarations: [productA, productB],
      }).status,
    ).toBe('conflict');

    const secondOperator = NodeThirdPartyDeclarationSchema.parse({
      schema: 'node-third-party-declaration/v1',
      declaredBy: 'example/second-operator',
      software: [
        {
          vendor: 'Another Vendor',
          product: 'different-lsp',
          units: [
            {
              transient: {
                kind: 'systemd',
                domain: 'system',
                osUid: null,
                unitPrefix: 'editor-lsp-',
                slice: 'workloads.slice',
              },
            },
          ],
        },
      ],
    });
    expect(
      attributeRuntimeTarget({
        target: target.target,
        definitions: [],
        catalog: emptyCatalog,
        sighting: target,
        thirdPartyDeclarations: [thirdPartyDeclaration, secondOperator],
      }).status,
    ).toBe('conflict');

    const page = await listObservedTargets({
      adapters: { systemd: adapter() },
      registry: createObservedTargetRegistry(),
      nodeId: 'node-alpha',
      bootId: async () => 'boot',
      signal,
      attribute: (sighting) =>
        attributeRuntimeTarget({
          target: sighting.target,
          definitions: [],
          catalog: emptyCatalog,
          sighting,
          thirdPartyDeclarations: [thirdPartyDeclaration],
        }),
    });
    const systemdPage = page.drivers.find((driver) => driver.kind === 'systemd');
    expect(systemdPage?.status).toBe('listed');
    if (systemdPage?.status === 'listed') {
      const lsp = systemdPage.targets.find(
        (entry) => entry.identity === 'editor-lsp-0-1001.service',
      );
      expect(lsp?.attribution?.status).toBe('third-party');
      expect('transient' in (lsp ?? {})).toBe(false);
    }
  });
});
