import { describe, expect, test } from 'bun:test';
import { link, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  type ProjectPresentationAssetRefusal,
  ProjectPresentationSchema,
} from '../../quality/src/passport-presentation-schema.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { unregisterHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  readHostAppReleasePresentation,
  readHostAppsPresentationAsset,
  readHostAppsPresentations,
  withHostAppPresentation,
} from '../src/host-apps/presentation.ts';
import { HostAppPresentationAssetReadSchema } from '../src/host-apps/presentation-contract.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from '../src/node/resident/node-read-limits.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { readResidentSocketFrame } from '../src/node/resident/socket-frame.ts';
import { presentationFromPassport } from '../src/release/passport-read.ts';
import {
  createPresentationNodeFixture,
  identity,
  PNG,
  sha256,
  writeNodeProfile,
} from './fixtures/host-apps-presentation.ts';

const roots = temporaryRoots();

const row = HostAppRowSchema.parse({
  identity: { ...identity, targetId: 'api' },
  management: 'release',
  selector: 'face-fixture/primary/production/api',
  alias: 'face-api',
  process: 'main',
  state: 'running',
  incident: null,
  releaseSha: 'd'.repeat(40),
  unit: 'shop-api.service',
  instance: { kind: 'systemd', invocationId: 'a'.repeat(32), pid: 1001 },
  pid: 1001,
  uptimeMs: 1000,
  restarts: 0,
  cpuUsageNSec: null,
  cpuPercent: null,
  memoryCurrentBytes: null,
  memoryPeakBytes: null,
  memoryHighBytes: null,
  memoryLimitBytes: null,
  tasksCurrent: null,
  contract: 'operator-v1',
});

describe('the face of a deployment', () => {
  test('is the icon and the picture the passport of its active release declares', async () => {
    const { catalogFile, releaseRoot } = await createPresentationNodeFixture({
      version: 1,
      icon: 'lucide:rocket',
      asset: 'docs/face.png',
    });
    await Bun.write(path.join(releaseRoot, 'docs', 'face.png'), PNG);
    const faced = withHostAppPresentation(
      row,
      await readHostAppsPresentations(catalogFile),
    );
    expect(faced.presentation).toEqual({
      icon: 'lucide:rocket',
      asset: {
        status: 'available',
        sha256: sha256(PNG),
        bytes: PNG.length,
        mediaType: 'image/png',
      },
    });
    expect(HostAppRowSchema.parse(faced)).toEqual(faced);
  });

  test('is absent for a release whose passport declares none', async () => {
    const { catalogFile } = await createPresentationNodeFixture();
    expect(
      withHostAppPresentation(row, await readHostAppsPresentations(catalogFile)),
    ).toEqual(row);
  });

  test('a declared picture the node cannot serve is unavailable, by its reason, and the icon stays', async () => {
    const outsidePicture = async () => {
      const outside = await roots('host-apps-face-outside-');
      await Bun.write(path.join(outside, 'face.png'), PNG);
      return path.join(outside, 'face.png');
    };
    const cases: [
      ProjectPresentationAssetRefusal,
      (releaseRoot: string) => Promise<unknown>,
    ][] = [
      ['asset-missing', async () => undefined],
      [
        'asset-too-large',
        (releaseRoot) =>
          Bun.write(
            path.join(releaseRoot, 'docs', 'face.png'),
            new Uint8Array(300 * 1024),
          ),
      ],
      [
        'asset-content-mismatch',
        (releaseRoot) =>
          Bun.write(path.join(releaseRoot, 'docs', 'face.png'), 'not a png'),
      ],
      [
        'asset-outside-root',
        async (releaseRoot) => {
          await Bun.write(path.join(releaseRoot, 'docs', '.keep'), '');
          await symlink(
            await outsidePicture(),
            path.join(releaseRoot, 'docs', 'face.png'),
          );
        },
      ],
      [
        'hard-linked',
        async (releaseRoot) => {
          await Bun.write(path.join(releaseRoot, 'docs', '.keep'), '');
          await link(await outsidePicture(), path.join(releaseRoot, 'docs', 'face.png'));
        },
      ],
      [
        'asset-not-a-file',
        async (releaseRoot) => {
          await Bun.write(path.join(releaseRoot, 'docs', '.keep'), '');
          await symlink(releaseRoot, path.join(releaseRoot, 'docs', 'face.png'));
        },
      ],
    ];
    for (const [reason, prepare] of cases) {
      const { catalogFile, releaseRoot } = await createPresentationNodeFixture({
        version: 1,
        icon: 'lucide:rocket',
        asset: 'docs/face.png',
      });
      await prepare(releaseRoot);
      const face = withHostAppPresentation(
        row,
        await readHostAppsPresentations(catalogFile),
      ).presentation;
      expect(face).toEqual({
        icon: 'lucide:rocket',
        asset: { status: 'unavailable', reason },
      });
    }
  });

  test.each(['releases', 'release'])(
    'refuses a linked %s directory below a registered runtime root',
    async (directory) => {
      const { catalogFile, releaseRoot } = await createPresentationNodeFixture(
        { version: 1, icon: 'lucide:rocket' },
        { linkedRuntimeRoot: true },
      );
      const read = async () =>
        withHostAppPresentation(row, await readHostAppsPresentations(catalogFile));
      expect((await read()).presentation).toEqual({ icon: 'lucide:rocket', asset: null });
      const original = directory === 'release' ? releaseRoot : path.dirname(releaseRoot);
      const moved = `${original}.moved`;
      await rename(original, moved);
      await symlink(moved, original);
      expect((await read()).presentation).toEqual({
        icon: null,
        asset: { status: 'unavailable', reason: 'passport-unreadable' },
      });
    },
  );

  test('accepts a release passport and picture hard-linked only to its own build-workspace, and serves the picture bytes', async () => {
    const { catalogFile, releaseRoot } = await createPresentationNodeFixture(
      { version: 1, icon: 'lucide:rocket', asset: 'docs/face.png' },
      { linkedRuntimeRoot: true },
    );
    const runtimeRoot = path.dirname(path.dirname(releaseRoot));
    const workspaceRoot = path.join(runtimeRoot, 'build-workspace');
    const releasePassport = path.join(releaseRoot, '.passport.json');
    const releaseAsset = path.join(releaseRoot, 'docs', 'face.png');
    await Bun.write(releaseAsset, PNG);
    await mkdir(path.join(workspaceRoot, 'docs'), { recursive: true });
    await link(releasePassport, path.join(workspaceRoot, '.passport.json'));
    await link(releaseAsset, path.join(workspaceRoot, 'docs', 'face.png'));

    const presentations = await readHostAppsPresentations(catalogFile);
    const faced = withHostAppPresentation(row, presentations);
    expect(faced.presentation).toEqual({
      icon: 'lucide:rocket',
      asset: {
        status: 'available',
        sha256: sha256(PNG),
        bytes: PNG.length,
        mediaType: 'image/png',
      },
    });
    expect(HostAppRowSchema.parse(faced)).toEqual(faced);

    const served = await readHostAppsPresentationAsset(presentations, sha256(PNG));
    expect(served.status).toBe('resolved');
    if (served.status === 'resolved') {
      expect(sha256(Buffer.from(served.base64, 'base64'))).toBe(sha256(PNG));
    }

    /* Adding a third external link turns both catalog read and asset byte fetch into hard-linked refusals. */
    const outside = await roots('host-apps-face-third-link-');
    await link(releaseAsset, path.join(outside, 'extra-face.png'));
    const afterAssetLink = withHostAppPresentation(
      row,
      await readHostAppsPresentations(catalogFile),
    );
    expect(afterAssetLink.presentation).toEqual({
      icon: 'lucide:rocket',
      asset: { status: 'unavailable', reason: 'hard-linked' },
    });
    expect(await readHostAppsPresentationAsset(presentations, sha256(PNG))).toEqual({
      schema: 'host-apps-presentation-asset/v1',
      status: 'presentation-asset-unavailable',
      sha256: sha256(PNG),
      reason: 'hard-linked',
    });

    await link(releasePassport, path.join(outside, 'extra-passport.json'));
    const afterPassportLink = withHostAppPresentation(
      row,
      await readHostAppsPresentations(catalogFile),
    );
    expect(afterPassportLink.presentation).toEqual({
      icon: null,
      asset: { status: 'unavailable', reason: 'hard-linked' },
    });
  });

  test('names passport read refusals explicitly instead of collapsing them to absent presentation', async () => {
    const outside = await roots('host-apps-face-passport-refusal-');

    /* External hard link on .passport.json reports hard-linked, never absent. */
    const externalHardLink = await createPresentationNodeFixture({
      version: 1,
      icon: 'lucide:rocket',
    });
    await link(
      path.join(externalHardLink.releaseRoot, '.passport.json'),
      path.join(outside, 'external-passport.json'),
    );
    expect(
      withHostAppPresentation(
        row,
        await readHostAppsPresentations(externalHardLink.catalogFile),
      ).presentation,
    ).toEqual({
      icon: null,
      asset: { status: 'unavailable', reason: 'hard-linked' },
    });

    /* Symlinked build-workspace cannot excuse a hard link outside the deployment root. */
    const symlinkWorkspace = await createPresentationNodeFixture({
      version: 1,
      icon: 'lucide:rocket',
    });
    const symOutsideDir = path.join(outside, 'fake-workspace');
    await mkdir(symOutsideDir, { recursive: true });
    await link(
      path.join(symlinkWorkspace.releaseRoot, '.passport.json'),
      path.join(symOutsideDir, '.passport.json'),
    );
    await symlink(
      symOutsideDir,
      path.join(
        path.dirname(path.dirname(symlinkWorkspace.releaseRoot)),
        'build-workspace',
      ),
    );
    expect(
      withHostAppPresentation(
        row,
        await readHostAppsPresentations(symlinkWorkspace.catalogFile),
      ).presentation,
    ).toEqual({
      icon: null,
      asset: { status: 'unavailable', reason: 'hard-linked' },
    });

    /* Corrupt JSON, symlinked passport, and invalid presentation section report passport-unreadable. */
    for (const sabotage of [
      async (releaseRoot: string) => {
        await writeFile(path.join(releaseRoot, '.passport.json'), '{not-json');
      },
      async (releaseRoot: string) => {
        const externalTarget = path.join(outside, `sym-${Math.random()}.json`);
        await writeFile(
          externalTarget,
          JSON.stringify({
            schemaVersion: 1,
            identity: { repositoryId: 'example/face' },
            presentation: { version: 1, icon: 'lucide:rocket' },
          }),
        );
        await rm(path.join(releaseRoot, '.passport.json'));
        await symlink(externalTarget, path.join(releaseRoot, '.passport.json'));
      },
      async (releaseRoot: string) => {
        await writeFile(
          path.join(releaseRoot, '.passport.json'),
          JSON.stringify({
            schemaVersion: 1,
            identity: { repositoryId: 'example/face' },
            presentation: { version: 2 },
          }),
        );
      },
    ]) {
      const fixture = await createPresentationNodeFixture({
        version: 1,
        icon: 'lucide:rocket',
      });
      await sabotage(fixture.releaseRoot);
      expect(
        withHostAppPresentation(row, await readHostAppsPresentations(fixture.catalogFile))
          .presentation,
      ).toEqual({
        icon: null,
        asset: { status: 'unavailable', reason: 'passport-unreadable' },
      });
    }

    /* Positive absence control: missing .passport.json still leaves presentation absent. */
    const absentFixture = await createPresentationNodeFixture({
      version: 1,
      icon: 'lucide:rocket',
    });
    await rm(path.join(absentFixture.releaseRoot, '.passport.json'));
    expect(
      withHostAppPresentation(
        row,
        await readHostAppsPresentations(absentFixture.catalogFile),
      ).presentation,
    ).toBeUndefined();
  });

  test('is shown only on a row of the release that declares it', async () => {
    const { catalogFile, releaseRoot } = await createPresentationNodeFixture({
      version: 1,
      icon: 'lucide:rocket',
    });
    await Bun.write(path.join(releaseRoot, 'docs', 'face.png'), PNG);
    const presentations = await readHostAppsPresentations(catalogFile);
    const retiring = HostAppRowSchema.parse({ ...row, releaseSha: 'c'.repeat(40) });
    expect(withHostAppPresentation(retiring, presentations)).toEqual(retiring);
    expect(withHostAppPresentation(row, presentations).presentation?.icon).toBe(
      'lucide:rocket',
    );
  });
});

describe('the picture by its sum', () => {
  test('is served as the bytes with that sum, and refused by name otherwise', async () => {
    const { catalogFile, releaseRoot } = await createPresentationNodeFixture({
      version: 1,
      asset: 'docs/face.png',
    });
    const picture = path.join(releaseRoot, 'docs', 'face.png');
    await Bun.write(picture, PNG);
    const faces = await readHostAppsPresentations(catalogFile);
    const served = await readHostAppsPresentationAsset(faces, sha256(PNG));
    expect(served.status).toBe('resolved');
    if (served.status !== 'resolved') return;
    expect(sha256(Buffer.from(served.base64, 'base64'))).toBe(sha256(PNG));
    expect(served).toMatchObject({ bytes: PNG.length, mediaType: 'image/png' });
    expect(await readHostAppsPresentationAsset(faces, 'e'.repeat(64))).toEqual({
      schema: 'host-apps-presentation-asset/v1',
      status: 'presentation-asset-unknown',
      sha256: 'e'.repeat(64),
    });
    const replaced = new Uint8Array([...PNG, 9]);
    await Bun.write(picture, replaced);
    expect(await readHostAppsPresentationAsset(faces, sha256(PNG))).toEqual({
      schema: 'host-apps-presentation-asset/v1',
      status: 'presentation-asset-digest-mismatch',
      sha256: sha256(PNG),
      actualSha256: sha256(replaced),
    });
    await rm(picture);
    expect(await readHostAppsPresentationAsset(faces, sha256(PNG))).toEqual({
      schema: 'host-apps-presentation-asset/v1',
      status: 'presentation-asset-unavailable',
      sha256: sha256(PNG),
      reason: 'asset-missing',
    });
  });

  test('through ordinary apps list and apps asset, with the old flag refused', async () => {
    const { catalogFile, releaseRoot } = await createPresentationNodeFixture({
      version: 1,
      asset: 'docs/face.png',
    });
    await Bun.write(path.join(releaseRoot, 'docs', 'face.png'), PNG);
    const operator = createHostAppsOperator({ catalogFile });
    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runHostAppsCli({
        args,
        operator,
        isTTY: false,
        write: (value) => {
          out += value;
        },
        stderr: (value) => {
          err += value;
        },
      });
      return { code, out, err };
    };
    const plain = await run(['list', '--json']);
    expect(plain.code).toBe(0);
    const facedRow = HostAppsSnapshotSchema.parse(JSON.parse(plain.out)).rows[0];
    expect(facedRow?.identity.targetId).toBe('api');
    expect(facedRow?.presentation?.asset).toMatchObject({ sha256: sha256(PNG) });
    const oldFlag = await run(['list', '--json', '--presentation']);
    expect(oldFlag.code).toBe(2);
    expect(oldFlag.err).toContain('presentation');
    const asset = await run(['asset', sha256(PNG)]);
    expect(asset.code).toBe(0);
    expect(HostAppPresentationAssetReadSchema.parse(JSON.parse(asset.out)).status).toBe(
      'resolved',
    );
    expect((await run(['asset', 'e'.repeat(64)])).code).toBe(2);
  });

  test('the installed Unix reader serves the CLI picture to the typed SDK at the size limit', async () => {
    const { root, catalogFile, releaseRoot } = await createPresentationNodeFixture(
      { version: 1, asset: 'docs/face.png' },
      { linkedRuntimeRoot: true },
    );
    const picture = path.join(releaseRoot, 'docs', 'face.png');
    const bytes = Buffer.alloc(MAX_PROJECT_PRESENTATION_ASSET_BYTES);
    bytes.set(PNG);
    await Bun.write(picture, bytes);
    const operator = createHostAppsOperator({ catalogFile });
    const face = withHostAppPresentation(
      row,
      await operator.presentations(),
    ).presentation;
    if (face?.asset?.status !== 'available') throw new Error('missing fixture picture');
    const sha = face.asset.sha256;
    let cliOutput = '';
    const exitCode = await runHostAppsCli({
      args: ['asset', sha],
      operator,
      isTTY: false,
      write: (value) => {
        cliOutput += value;
      },
      stderr: () => undefined,
    });
    expect(exitCode).toBe(0);
    const fromCli = HostAppPresentationAssetReadSchema.parse(JSON.parse(cliOutput));
    if (fromCli.status !== 'resolved') throw new Error(`CLI picture: ${fromCli.status}`);

    const profileFile = await writeNodeProfile(root, catalogFile);
    const socketPath = path.join(root, 'read.sock');
    const service = await startResidentNodeReadService({ profileFile, socketPath });
    try {
      const client = createNodeReadOnlyClient({
        delivery: createLocalResidentNodeReadDelivery({ socketPath }),
      });
      const snapshot = await client.call(
        nodeReadRequest({ operation: 'host-apps-snapshot' }),
      );
      if (
        snapshot.status !== 'supported' ||
        snapshot.response.status !== 'ok' ||
        snapshot.response.operation !== 'host-apps-snapshot' ||
        snapshot.response.result.schema !== 'host-apps-snapshot/v4'
      )
        throw new Error(`unexpected resident snapshot outcome: ${snapshot.status}`);
      const [snapshotRow] = HostAppsSnapshotSchema.parse(snapshot.response.result).rows;
      expect(snapshotRow?.presentation).toEqual(face);

      const readSnapshot = (knownRevision: string | null) =>
        client.call(nodeReadRequest({ operation: 'host-apps-snapshot', knownRevision }));
      const baseline = await readSnapshot(null);
      if (
        baseline.status !== 'supported' ||
        baseline.response.status !== 'ok' ||
        baseline.response.operation !== 'host-apps-snapshot' ||
        baseline.response.result.schema !== 'host-apps-conditional-read/v1' ||
        baseline.response.result.status !== 'full'
      )
        throw new Error(`unexpected conditional snapshot outcome: ${baseline.status}`);
      const revision = baseline.response.result.revision;
      expect(await readSnapshot(revision)).toMatchObject({
        response: { result: { status: 'unchanged', revision } },
      });

      const read = (sha256: string) =>
        client.call(
          nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256 }),
        );
      const fresh = await read(sha);
      if (
        fresh.status !== 'supported' ||
        fresh.response.status !== 'ok' ||
        fresh.response.operation !== 'host-apps-presentation-asset-read' ||
        fresh.response.result.status !== 'resolved'
      )
        throw new Error(`unexpected resident picture outcome: ${fresh.status}`);
      const received = fresh.response.result;
      expect(received).toEqual(fromCli);
      expect(received.mediaType).toBe('image/png');
      expect(received.bytes).toBe(MAX_PROJECT_PRESENTATION_ASSET_BYTES);
      expect(sha256(Buffer.from(received.base64, 'base64'))).toBe(sha256(bytes));
      expect(Buffer.byteLength(JSON.stringify(fresh.response)) + 1).toBeLessThan(
        MAX_RESIDENT_NODE_READ_RESPONSE_BYTES,
      );

      const invalid = {
        ...nodeReadRequest({
          operation: 'host-apps-presentation-asset-read',
          sha256: sha,
        }),
        path: 'docs/face.png',
      };
      expect(await readResidentSocketFrame(invalid, { socketPath })).toMatchObject({
        status: 'refused',
        requestId: invalid.requestId,
        reason: 'invalid-request',
      });

      const overLimit = Buffer.concat([bytes, Buffer.of(0)]);
      const oversizedBase64 = overLimit.toString('base64');
      expect(oversizedBase64.length).toBe(received.base64.length);
      expect(
        HostAppPresentationAssetReadSchema.safeParse({
          ...received,
          base64: oversizedBase64,
        }).success,
      ).toBe(false);
      await Bun.write(picture, overLimit);
      expect(await readSnapshot(revision)).toMatchObject({
        response: {
          result: {
            status: 'full',
            snapshot: {
              rows: [
                {
                  presentation: {
                    asset: { status: 'unavailable', reason: 'asset-too-large' },
                  },
                },
              ],
            },
          },
        },
      });
      for (const digest of [sha, sha256(overLimit)]) {
        expect(await read(digest)).toMatchObject({
          status: 'supported',
          response: {
            status: 'ok',
            result: { status: 'presentation-asset-unknown', sha256: digest },
          },
        });
      }
      await Bun.write(picture, bytes);
      expect(
        (await unregisterHostAppsDeployment({ catalogFile, identity })).removed,
      ).toBe(true);
      expect(await read(sha)).toMatchObject({
        status: 'supported',
        response: {
          status: 'ok',
          result: { status: 'presentation-asset-unknown', sha256: sha },
        },
      });
    } finally {
      await service.close();
    }
  });
});

test('the node reads the presentation of a passport as Quality declares it', () => {
  for (const presentation of [
    { version: 1, icon: 'lucide:rocket' },
    { version: 1, asset: 'docs/face.webp' },
    { version: 1, icon: 'lucide:rocket', asset: 'docs/face.svg' },
    { version: 1, shortName: 'Tools' },
    { version: 1, icon: 'lucide:rocket', shortName: 'Tools' },
  ]) {
    const accepted = ProjectPresentationSchema.parse(presentation);
    expect(presentationFromPassport({ presentation })).toEqual({
      status: 'declared',
      icon: accepted.icon ?? null,
      asset: accepted.asset ?? null,
    });
  }
  for (const presentation of [
    { version: 1 },
    { version: 1, icon: '<script>' },
    { version: 1, asset: '../outside/face.png' },
    { version: 1, asset: '/etc/face.png' },
    { version: 1, asset: 'docs/face.gif' },
    { version: 1, shortName: ' Tools ' },
    { version: 1, shortName: 'owner/tools' },
    { version: 1, icon: 'lucide:rocket', extra: true },
  ]) {
    expect(ProjectPresentationSchema.safeParse(presentation).success).toBe(false);
    expect(presentationFromPassport({ presentation })).toEqual({ status: 'unreadable' });
  }
  expect(presentationFromPassport({})).toEqual({ status: 'absent' });
  expect(presentationFromPassport({ presentation: { version: 2 } })).toEqual({
    status: 'unreadable',
  });
});

test('a shortName-only passport leaves host-apps row presentation absent while icon plus shortName keeps the icon', async () => {
  const root = await roots('face-shortname-');
  const shaOnly = 'c'.repeat(40);
  const shaWithIcon = 'd'.repeat(40);
  const releaseOnly = path.join(root, 'releases', shaOnly);
  const releaseIcon = path.join(root, 'releases', shaWithIcon);
  await mkdir(releaseOnly, { recursive: true });
  await mkdir(releaseIcon, { recursive: true });
  await writeFile(
    path.join(releaseOnly, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/tools',
        project: 'acmetools',
        productName: 'AcmeTools',
      },
      presentation: { version: 1, shortName: 'Tools' },
    }),
  );
  await writeFile(
    path.join(releaseIcon, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/tools',
        project: 'acmetools',
        productName: 'AcmeTools',
      },
      presentation: { version: 1, icon: 'lucide:rocket', shortName: 'Tools' },
    }),
  );
  expect(await readHostAppReleasePresentation(root, shaOnly)).toBeNull();
  expect((await readHostAppReleasePresentation(root, shaWithIcon))?.presentation).toEqual(
    {
      icon: 'lucide:rocket',
      asset: null,
    },
  );
});
