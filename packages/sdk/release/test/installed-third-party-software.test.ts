import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import type { HostAppsCatalog } from '../src/host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { runNodeUnitDeclare } from '../src/node/unit-declare-cli.ts';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import {
  createMacosThirdParty,
  homebrewFormula,
  parseCodeSignature,
} from '../src/runtime/driver/macos-third-party.ts';
import {
  type NodeThirdPartyDeclaration,
  readNodeThirdPartyDeclarations,
} from '../src/runtime/driver/third-party.ts';
import { attributeRuntimeTarget } from '../src/runtime/target/attribution.ts';
import type { ObservedTargetSighting } from '../src/runtime/target/observed-targets.ts';
import type { NodeUnitDeclaration } from '../src/runtime/target/unit-declarations.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const tempRoot = temporaryRoots();
async function temporaryRoot(): Promise<string> {
  const root = await tempRoot('devkit-third-party-');
  return root;
}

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
const container = (id: string): RuntimeTarget => ({
  kind: 'container',
  engine: 'docker',
  managerScope: 'default',
  containerId: id.repeat(64),
});
const unit = (name: string): Extract<RuntimeTarget, { kind: 'systemd' }> => ({
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: name,
});

const operator: NodeThirdPartyDeclaration = {
  schema: 'node-third-party-declaration/v1',
  declaredBy: 'example/operator',
  software: [
    {
      vendor: 'Example Messaging',
      product: 'bot-api-server',
      units: [
        {
          container: {
            engine: 'docker',
            managerScope: 'default',
            compose: { workingDirectory: '/srv/bot-api' },
          },
        },
      ],
    },
    {
      vendor: 'Example Networks',
      product: 'tunnel',
      units: [
        {
          target: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unit: 'tunnel.service',
          },
        },
      ],
    },
  ],
};

function attribute(
  target: RuntimeTarget,
  sighting: Partial<ObservedTargetSighting> & { identity: string },
  declarations: {
    thirdParty?: NodeThirdPartyDeclaration[];
    units?: NodeUnitDeclaration[];
  } = {},
) {
  return attributeRuntimeTarget({
    target,
    definitions: [],
    catalog: emptyCatalog,
    sighting,
    thirdPartyDeclarations: declarations.thirdParty ?? [operator],
    unitDeclarations: declarations.units ?? [],
  });
}

describe('an operator declares somebody else’s software', () => {
  test('a container and a unit are third-party, with vendor, product and provenance', () => {
    expect(
      attribute(container('a'), {
        identity: 'bot-api',
        compose: { workingDirectory: '/srv/bot-api/deploy', service: 'api' },
      }),
    ).toEqual({
      status: 'third-party',
      product: null,
      thirdParty: {
        evidence: 'operator-declaration',
        vendor: 'Example Messaging',
        product: 'bot-api-server',
        path: null,
        teamId: null,
        declaredBy: 'example/operator',
      },
      provenance: [
        {
          source: 'installation-declaration',
          identity: 'third-party:example/operator/Example Messaging/bot-api-server',
          revision: null,
        },
      ],
    });
    expect(
      attribute(unit('tunnel.service'), { identity: 'tunnel.service' }),
    ).toMatchObject({
      status: 'third-party',
      thirdParty: { vendor: 'Example Networks' },
    });
    /* A project of the same shape elsewhere is not the declared software. */
    expect(
      attribute(container('b'), {
        identity: 'other',
        compose: { workingDirectory: '/srv/bot-api-other' },
      }).status,
    ).toBe('unknown');
  });

  test('a statement outranks the platform reading, and a product outranks both', () => {
    const packaged: Partial<ObservedTargetSighting> & { identity: string } = {
      identity: 'tunnel.service',
      platform: {
        evidence: 'dpkg-package',
        packages: ['tunnel'],
        path: '/usr/lib/systemd/system/tunnel.service',
      },
    };
    expect(attribute(unit('tunnel.service'), packaged).status).toBe('third-party');
    expect(attribute(unit('tunnel.service'), packaged, { thirdParty: [] }).status).toBe(
      'platform',
    );
    expect(
      attribute(unit('tunnel.service'), packaged, {
        units: [
          {
            schema: 'node-unit-declaration/v1',
            repositoryId: 'example/product',
            identity,
            units: [{ target: unit('tunnel.service'), role: 'egress' }],
          },
        ],
      }),
    ).toMatchObject({ status: 'declared', product: { repositoryId: 'example/product' } });
  });

  test('two operators naming one unit as different software is a conflict', () => {
    const other: NodeThirdPartyDeclaration = {
      schema: 'node-third-party-declaration/v1',
      declaredBy: 'example/second-operator',
      software: [
        {
          vendor: 'Somebody Else',
          product: 'tunnel',
          units: [
            {
              target: {
                kind: 'systemd',
                domain: 'system',
                osUid: null,
                unit: 'tunnel.service',
              },
            },
          ],
        },
      ],
    };
    expect(
      attribute(
        unit('tunnel.service'),
        { identity: 'tunnel.service' },
        { thirdParty: [operator, other] },
      ),
    ).toMatchObject({ status: 'conflict', product: null });
  });

  test('the installer command checks, writes and withdraws an operator declaration', async () => {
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
    const file = path.join(targetRoot, 'third-party.json');
    await writeFile(file, JSON.stringify(operator));
    const answers: { schema: string; status: string; units: number }[] = [];
    const run = (args: string[]) =>
      runNodeUnitDeclare({
        args: [...args, '--format', 'json'],
        targetRoot,
        write: (value) => answers.push(JSON.parse(value)),
      });
    await run(['--declaration', file, '--check']);
    await run(['--declaration', file]);
    expect((await readNodeThirdPartyDeclarations(paths.stateRoot)).declarations).toEqual([
      operator,
    ]);
    await run(['--remove-third-party', 'example/operator']);
    await run(['--remove-third-party', 'example/operator']);
    expect(answers.map((answer) => answer.status)).toEqual([
      'would-write',
      'written',
      'removed',
      'absent',
    ]);
    expect(answers[0]).toMatchObject({
      schema: 'node-third-party-declaration-answer/v1',
      units: 2,
    });
    await expect(
      run(['--remove-third-party', 'example/operator', '--remove', 'example/product']),
    ).rejects.toThrow('exactly one of');

    const withTransient: NodeThirdPartyDeclaration = {
      ...operator,
      software: [
        ...operator.software,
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
              },
            },
          ],
        },
      ],
    };
    const transientFile = path.join(targetRoot, 'third-party-transient.json');
    await writeFile(transientFile, JSON.stringify(withTransient));
    await run(['--declaration', transientFile, '--check']);
    await run(['--declaration', transientFile]);
    expect(answers.at(-2)).toMatchObject({ status: 'would-write', units: 3 });
    expect(answers.at(-1)).toMatchObject({ status: 'written', units: 3 });
    expect((await readNodeThirdPartyDeclarations(paths.stateRoot)).declarations).toEqual([
      withTransient,
    ]);

    const badTransientFile = path.join(targetRoot, 'third-party-transient-bad.json');
    await writeFile(
      badTransientFile,
      JSON.stringify({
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
                },
              },
            ],
          },
        ],
      }),
    );
    await expect(run(['--declaration', badTransientFile, '--check'])).rejects.toThrow(
      'requires slice, programRoot or workingDirectory',
    );
  });
});

/* `codesign -dv --verbose=2` as it prints a Developer ID application, on stderr. */
const signed = (team: string, name = 'Example Software GmbH') =>
  [
    'Executable=/Applications/Example.app/Contents/MacOS/Example',
    'Identifier=com.example.agent',
    'Format=app bundle with Mach-O universal (x86_64 arm64)',
    `Authority=Developer ID Application: ${name} (${team})`,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    `TeamIdentifier=${team}`,
  ].join('\n');

describe('evidence that somebody else wrote it, without a declaration', () => {
  test('a Developer ID signature names its vendor; nothing else does', () => {
    expect(parseCodeSignature(signed('ABCDE12345'))).toEqual({
      vendor: 'Example Software GmbH',
      teamId: 'ABCDE12345',
      identifier: 'com.example.agent',
    });
    /* Ad hoc, an App Store signature, a team the certificate was not issued to. */
    expect(
      parseCodeSignature('Identifier=x\nSignature=adhoc\nTeamIdentifier=not set'),
    ).toBeNull();
    expect(
      parseCodeSignature(
        'Identifier=x\nAuthority=Apple Mac OS Application Signing\nTeamIdentifier=ABCDE12345',
      ),
    ).toBeNull();
    expect(
      parseCodeSignature(
        signed('ABCDE12345').replace(
          'TeamIdentifier=ABCDE12345',
          'TeamIdentifier=ZZZZZ99999',
        ),
      ),
    ).toBeNull();
  });

  test('an agent nested in its application is the application’s, read once per version', async () => {
    const root = await temporaryRoot();
    const bundle = path.join(root, 'Applications/Example.app');
    await mkdir(path.join(bundle, 'Contents/Components/Agent.app/Contents/MacOS'), {
      recursive: true,
    });
    await writeFile(path.join(bundle, 'Contents/Info.plist'), '<plist/>');
    const asked: string[] = [];
    const codesign = hostCommandStub(async ({ args }) => {
      asked.push(args.at(-1) ?? '');
      return { exitCode: 0, stdout: '', stderr: signed('ABCDE12345') };
    });
    const thirdParty = createMacosThirdParty({ command: codesign });
    const program = path.join(
      bundle,
      'Contents/Components/Agent.app/Contents/MacOS/Agent',
    );
    expect(await thirdParty(program)).toEqual({
      evidence: 'macos-signed-bundle',
      vendor: 'Example Software GmbH',
      product: 'com.example.agent',
      path: bundle,
      teamId: 'ABCDE12345',
      declaredBy: null,
    });
    await thirdParty(program);
    expect(asked).toEqual([bundle]);
    /* The application updated: its Info.plist changed, so the signature is read again. */
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(bundle, 'Contents/Info.plist'), later, later);
    await thirdParty(program);
    expect(asked).toEqual([bundle, bundle]);
  });

  test('an unsigned bundle names nobody', async () => {
    const root = await temporaryRoot();
    const bundle = path.join(root, 'Applications/Unsigned.app');
    await mkdir(path.join(bundle, 'Contents/MacOS'), { recursive: true });
    await writeFile(path.join(bundle, 'Contents/Info.plist'), '<plist/>');
    const thirdParty = createMacosThirdParty({
      command: hostCommandStub(async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'code object is not signed at all',
      })),
    });
    expect(await thirdParty(path.join(bundle, 'Contents/MacOS/Unsigned'))).toBeNull();
  });

  test('a program that resolves into a Homebrew keg with its receipt is the formula', async () => {
    const root = await temporaryRoot();
    const keg = path.join(root, 'homebrew/Cellar/postgresql@18/18.1');
    await mkdir(path.join(keg, 'bin'), { recursive: true });
    await writeFile(path.join(keg, 'bin/postgres'), '');
    await writeFile(path.join(keg, 'INSTALL_RECEIPT.json'), '{}');
    await mkdir(path.join(root, 'homebrew/opt'), { recursive: true });
    await symlink(keg, path.join(root, 'homebrew/opt/postgresql@18'));
    expect(
      await homebrewFormula(path.join(root, 'homebrew/opt/postgresql@18/bin/postgres')),
    ).toEqual({
      evidence: 'homebrew-formula',
      vendor: 'Homebrew',
      product: 'postgresql@18',
      path: keg,
      teamId: null,
      declaredBy: null,
    });
    /* A directory named like a keg, without the receipt Homebrew writes, is not one. */
    const fake = path.join(root, 'elsewhere/Cellar/tool/1.0/bin');
    await mkdir(fake, { recursive: true });
    await writeFile(path.join(fake, 'tool'), '');
    expect(await homebrewFormula(path.join(fake, 'tool'))).toBeNull();
  });

  test('the listing gives an installed agent its vendor and leaves the OS its own', async () => {
    const printed: Record<string, string> = {
      'gui/501/com.example.agent': [
        'gui/501/com.example.agent = {',
        '\tpath = /Library/LaunchAgents/com.example.agent.plist',
        '\tprogram = /Applications/Example.app/Contents/MacOS/Agent',
        '}',
      ].join('\n'),
      'gui/501/com.apple.Dock.agent': [
        'gui/501/com.apple.Dock.agent = {',
        '\tpath = /System/Library/LaunchAgents/com.apple.Dock.plist',
        '\tprogram = /System/Library/CoreServices/Dock.app/Contents/MacOS/Dock',
        '}',
      ].join('\n'),
    };
    const adapter = createLaunchdRuntimeAdapter({
      nodeId: 'node-alpha',
      bootId: async () => 'boot',
      enumerate: { domains: [{ domain: 'gui', osUid: 501 }] },
      systemJob: async () => null,
      thirdParty: async (program) =>
        program.startsWith('/Applications/Example.app/')
          ? {
              evidence: 'macos-signed-bundle',
              vendor: 'Example Software GmbH',
              product: 'com.example.agent',
              path: '/Applications/Example.app',
              teamId: 'ABCDE12345',
              declaredBy: null,
            }
          : null,
      command: hostCommandStub(async ({ args }) => {
        const [, address = ''] = args;
        if (address === 'gui/501')
          return {
            exitCode: 0,
            stderr: '',
            stdout: [
              'gui/501 = {',
              '\tservices = {',
              '\t\t201\t0\tcom.example.agent',
              '\t\t202\t0\tcom.apple.Dock.agent',
              '\t}',
              '}',
            ].join('\n'),
          };
        return { exitCode: 0, stderr: '', stdout: printed[address] ?? '' };
      }),
    });
    const listing = await adapter.listObserved?.({
      signal: new AbortController().signal,
    });
    if (listing?.status !== 'listed') throw new Error('launchd did not list');
    const byLabel = new Map(listing.targets.map((target) => [target.identity, target]));
    expect(byLabel.get('com.example.agent')?.thirdParty?.vendor).toBe(
      'Example Software GmbH',
    );
    expect(byLabel.get('com.example.agent')?.platform).toBeUndefined();
    expect(byLabel.get('com.apple.Dock.agent')?.platform?.evidence).toBe(
      'macos-system-volume',
    );
    expect(byLabel.get('com.apple.Dock.agent')?.thirdParty).toBeUndefined();
  });
});
