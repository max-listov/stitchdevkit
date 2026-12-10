import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consumerOriginProfilePath, writeConsumerOriginProfile } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import {
  bindMachineToOrigin,
  describeOriginBehindInstalled,
  describeOriginBinding,
  describeOriginBindingLine,
  type OriginBinding,
  OriginBindingSchema,
  originBehindInstalledVersion,
} from '../src/host-apps/origin-binding.ts';

/**
 * The authority a machine actually resolves from, said out loud.
 *
 * The signed origin is the declared canonical source and the public mirror is
 * declared a witness. Measured across a fleet on 2026-08-26: the profile that
 * binds a machine to an origin was installed on **no machine at all**, so every
 * consumer resolved from the mirror by default and the canon was true only on
 * paper. Nothing was broken and nothing said anything — the one place the truth
 * surfaced was a single consumer's receipt, after its update had already gone
 * to the witness.
 *
 * The reader for this profile had existed for a while. What never existed was a
 * writer, and a mechanism nobody invokes is indistinguishable from one that is
 * not there.
 */
const tempRoot = temporaryRoots();

const KEY = '-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n';

async function machine(): Promise<{
  targetRoot: string;
  originRoot: string;
  key: string;
}> {
  const root = await tempRoot('devkit-binding-');
  const targetRoot = path.join(root, 'machine');
  const originRoot = path.join(root, 'origin');
  await mkdir(path.join(targetRoot, 'etc/stitchdevkit'), { recursive: true });
  await mkdir(originRoot, { recursive: true });
  const key = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
  await writeFile(key, KEY);
  return { targetRoot, originRoot, key };
}

describe('a machine bound to its authority', () => {
  test('an unbound machine says so instead of saying nothing', async () => {
    const { targetRoot } = await machine();
    const binding = await describeOriginBinding({ platform: 'linux', targetRoot });
    expect(binding.status).toBe('unbound');
    /* The point of the field: what answers instead is named, not inferred. */
    expect(binding.resolvesFrom).toBe('public-mirror');
    expect(binding.profilePath).toBe(
      consumerOriginProfilePath({ platform: 'linux', targetRoot }),
    );
    expect(describeOriginBindingLine(binding)).toContain('not bound to a signed origin');
  });

  test('binding writes the profile and reports what it bound to', async () => {
    const { targetRoot, originRoot, key } = await machine();
    const binding = await bindMachineToOrigin({
      originRoot,
      publicKeyPath: key,
      platform: 'linux',
      targetRoot,
    });
    expect(binding.status).toBe('bound');
    if (binding.status !== 'bound') throw new Error('Binding did not take');
    expect(binding.originRoot).toBe(originRoot);
    expect(binding.resolvesFrom).toBe('signed-origin');
    /* An origin with no readable channel head is bound but says nothing more. */
    expect(binding.channelVersion).toBe(null);
    const written = JSON.parse(
      await readFile(
        consumerOriginProfilePath({ platform: 'linux', targetRoot }),
        'utf8',
      ),
    );
    expect(written).toEqual({
      schema: 'consumer-origin-profile/v1',
      originRoot,
      publicKeyPath: key,
    });
  });

  test('binding to a key that cannot be read is refused, not written', async () => {
    const { targetRoot, originRoot } = await machine();
    await expect(
      writeConsumerOriginProfile({
        originRoot,
        publicKeyPath: path.join(targetRoot, 'etc/stitchdevkit/absent.pem'),
        platform: 'linux',
        targetRoot,
      }),
    ).rejects.toThrow('not bound');
    /*
     * Writing it would have produced exactly the `corrupt` state the reader
     * reports — a machine that refuses to update at all, which is worse than
     * the unbound state the operator was trying to leave.
     */
    expect((await describeOriginBinding({ platform: 'linux', targetRoot })).status).toBe(
      'unbound',
    );
  });

  test('a profile naming an unreadable key reads as unusable, not as unbound', async () => {
    const { targetRoot, originRoot, key } = await machine();
    await bindMachineToOrigin({
      originRoot,
      publicKeyPath: key,
      platform: 'linux',
      targetRoot,
    });
    await rm(key);
    const binding = await describeOriginBinding({ platform: 'linux', targetRoot });
    expect(binding.status).toBe('unreadable');
    expect(binding.resolvesFrom).toBe('nothing');
    expect(describeOriginBindingLine(binding)).toContain('nothing answers');
  });

  test('installation reports the binding whether or not it was asked to bind', async () => {
    let receipt: Record<string, unknown> = {};
    let printed = '';
    await runHostAppsInstallCli({
      args: [],
      uid: 0,
      install: async (options) => {
        receipt = { originBindingRequested: options.originBinding ?? null };
        return {
          schema: 'host-apps-install-receipt/v2',
          version: '0.0.0',
          updateScheduler: null,
          executable: '/usr/local/bin/apps',
          commands: {},
          binary: {
            path: '/usr/local/lib/stitchdevkit/apps/0.0.0/stitchdevkit-node',
            sha256: 'f'.repeat(64),
            bytes: 1,
            logicalCommands: 0,
          },
          profile: {
            schema: 'host-apps-profile/v1',
            mode: 'systemd',
            nodeId: 'example',
            environment: 'production',
            stateRoot: '/var/lib/example',
          },
          identity: {
            schema: 'node-identity/v1',
            nodeId: 'example',
            assignedAt: '2026-08-26T00:00:00.000Z',
            assignedByVersion: '0.0.0',
            previousNodeIds: [],
            origin: 'f'.repeat(64),
          },
          capabilities: {
            schema: 'release-node-capabilities/v1',
            nodeId: 'example',
            revision: 1,
            capabilities: [],
          },
          nodePlane: {
            manifest: {
              schema: 'node-plane-manifest/v1',
              nodeId: 'example',
              revision: 0,
              engineVersion: '0.0.0',
              plane: {
                invocation: 'on-demand-multicall',
                managerRead: 'batched-rpc',
                residentDaemon: false,
              },
              residentRead: null,
              capabilities: [],
              lifecycle: {
                delivery: 'cursor-read',
                topic: null,
                binding: { status: 'not-declared', adapter: null },
              },
              logFollow: {
                operation: 'node-release-log-follow',
                profile: 'release-log-follow',
                stableCursor: true,
              },
              publishedAt: '2026-08-26T00:00:00.000Z',
            },
            sha256: 'f'.repeat(64),
          },
          engineFreshness: {
            schema: 'node-engine-freshness/v1',
            status: 'unbound',
            installedVersion: '0.0.0',
            authorityVersion: null,
            authorityRevision: null,
            authorityReleaseDigest: null,
            checkedAt: '2026-08-26T00:00:00.000Z',
            detail: 'this node has no bound signed authority',
          },
          surface: { schema: 'node-surface/v1', major: 1, minor: 1, minimumMajor: 1 },
          stateRoot: '/var/lib/example',
          bootUnit: null,
          updateTimer: null,
          readServiceUnit: null,
          observationDescriptor: null,
          observationDeclaration: null,
          reclaimedSurfaces: [],
          originBinding: {
            status: 'unbound',
            profilePath: '/etc/stitchdevkit/origin-profile.json',
            resolvesFrom: 'public-mirror',
          },
          /* Nothing to compare against on an unbound machine. */
          originBehindInstalled: null,
        };
      },
      write: (value) => {
        printed += value;
      },
    });
    expect(receipt.originBindingRequested).toBe(null);
    /* Stated on every install, so nobody has to go looking for it. */
    expect(JSON.parse(printed).originBinding.status).toBe('unbound');
  });

  test('the two binding flags are given together or not at all', async () => {
    await expect(
      runHostAppsInstallCli({
        args: ['--origin-root', '/srv/origin'],
        uid: 0,
        install: async () => {
          throw new Error('must not install');
        },
      }),
    ).rejects.toThrow('together or not at all');
    await expect(
      runHostAppsInstallCli({
        args: ['--trust-key', '/etc/key.pem'],
        uid: 0,
        install: async () => {
          throw new Error('must not install');
        },
      }),
    ).rejects.toThrow('together or not at all');
    /* A relative path is not a machine-wide trust root and never was. */
    await expect(
      runHostAppsInstallCli({
        args: ['--origin-root', 'origin', '--trust-key', '/etc/key.pem'],
        uid: 0,
        install: async () => {
          throw new Error('must not install');
        },
      }),
    ).rejects.toThrow('absolute');
  });

  test('both flags together reach the installer as one binding', async () => {
    let seen: unknown = null;
    await runHostAppsInstallCli({
      args: ['--origin-root', '/srv/origin', '--trust-key', '/etc/key.pem'],
      uid: 0,
      install: async (options) => {
        seen = options.originBinding;
        throw new Error('stop after the argument check');
      },
    }).catch(() => undefined);
    expect(seen).toEqual({
      originRoot: '/srv/origin',
      publicKeyPath: '/etc/key.pem',
    });
  });
});

/*
 * The comparison existed and ran only at the moment of binding, so a machine could
 * walk past its own signed copy in silence. Measured on a live Darwin node: it ran
 * 0.125.0 while its replica's channel head said 0.118.0 and its release directory
 * held nothing from the last seven waves — and every install receipt in between
 * said `bound`, which reads as "agreed".
 */
describe('a machine that has walked past its own origin', () => {
  /* Built through the schema, so a binding the contract would refuse cannot be tested. */
  const bound = (channelVersion: string | null): OriginBinding =>
    OriginBindingSchema.parse({
      status: 'bound',
      profilePath: '/etc/stitchdevkit/origin-profile.json',
      originRoot: '/srv/origin',
      resolvesFrom: 'signed-origin',
      channelVersion,
      freshness: null,
    });
  const unbound: OriginBinding = OriginBindingSchema.parse({
    status: 'unbound',
    profilePath: '/etc/stitchdevkit/origin-profile.json',
    resolvesFrom: 'public-mirror',
  });

  test('an origin behind the installed version is named with both numbers', () => {
    const lag = originBehindInstalledVersion(bound('0.118.0'), '0.125.0');
    expect(lag).toEqual({ origin: '0.118.0', installed: '0.125.0' });
    if (!lag) throw new Error('expected a lag');
    const sentence = describeOriginBehindInstalled(lag);
    expect(sentence).toContain('0.118.0');
    expect(sentence).toContain('0.125.0');
    /* And it says what to do, because a notice nobody can act on is noise. */
    expect(sentence).toContain('devkit source --github-releases');
  });

  test('an origin at or ahead of the install says nothing, and neither does no origin', () => {
    expect(originBehindInstalledVersion(bound('0.125.0'), '0.125.0')).toBeNull();
    expect(originBehindInstalledVersion(bound('0.126.0'), '0.125.0')).toBeNull();
    /* A store whose channel head cannot be read has nothing to compare. */
    expect(originBehindInstalledVersion(bound(null), '0.125.0')).toBeNull();
    expect(originBehindInstalledVersion(unbound, '0.125.0')).toBeNull();
  });
});
