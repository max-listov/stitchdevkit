import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  defineReleaseArtifactChannel,
  type ReleaseArtifactChannel,
} from '../src/artifact-channel/contract.ts';
import {
  createArtifactDeliveryProbe,
  measureArtifactAsset,
  verifyArtifactDelivery,
} from '../src/artifact-channel/delivery.ts';
import type { ReleaseProbeContext } from '../src/contract/adapters.ts';
import {
  createBareRepoFixture,
  createSignedManifest,
  createSigningPair,
  GZIP_PAYLOAD,
} from './artifact-channel-delivery-helpers.ts';
import { portableProject } from './fixtures/portable-project.ts';

const temp = temporaryRoots();

describe('measureArtifactAsset, verifyArtifactDelivery and createArtifactDeliveryProbe', () => {
  test('live HTTP delivery probe lifecycle: activation publishes, rollback/recovery do not, and error modes fail closed', async () => {
    const root = await temp('artifact-delivery-http-');
    const { bareRepo, shaV1, shaV2 } = await createBareRepoFixture(root);
    const releaseRoot = path.join(root, 'release');
    const distributionDir = path.join(root, 'dist');
    await mkdir(releaseRoot, { recursive: true });
    await mkdir(distributionDir, { recursive: true });

    const signing = createSigningPair();

    type ServerMode =
      | 'published-v1'
      | 'published-v2'
      | 'unpublished-503'
      | 'other-503'
      | 'json-asset'
      | 'non-gzip-asset'
      | 'missing-asset'
      | 'chunked-1byte'
      | 'stall-manifest'
      | 'stall-asset';

    let mode: ServerMode = 'published-v1';

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const url = new URL(request.url);
        const origin = url.origin;

        if (url.pathname === '/cli/channels/stable/manifest.json') {
          if (mode === 'stall-manifest') {
            // sleeps: simulate an unresponsive manifest endpoint so the delivery timeout fires.
            await Bun.sleep(500);
            return new Response('late', { status: 200 });
          }
          if (mode === 'unpublished-503') {
            return new Response('CLI_CHANNEL_UNPUBLISHED', { status: 503 });
          }
          if (mode === 'other-503') {
            return new Response('upstream overloaded', { status: 503 });
          }
          const version = mode === 'published-v1' ? '1.0.0' : '1.1.0';
          const commit = mode === 'published-v1' ? shaV1 : shaV2;
          return new Response(
            JSON.stringify(createSignedManifest(origin, version, commit, signing)),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.pathname === '/cli/channels/stable/example-cli-linux-x64.gz') {
          if (mode === 'stall-asset') {
            const stalled = new ReadableStream<Uint8Array>({
              async start(controller) {
                // sleeps: hold asset body open after 200 headers so the asset timeout aborts the read.
                await Bun.sleep(500);
                controller.close();
              },
            });
            return new Response(stalled, {
              status: 200,
              headers: { 'content-type': 'application/gzip' },
            });
          }
          if (mode === 'missing-asset') {
            return new Response('not found', { status: 404 });
          }
          if (mode === 'json-asset') {
            return new Response('{"error":"not an archive"}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (mode === 'non-gzip-asset') {
            return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            });
          }
          if (mode === 'chunked-1byte') {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0x1f]));
                controller.enqueue(new Uint8Array([0x8b]));
                controller.enqueue(new Uint8Array([0x08]));
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/gzip' },
            });
          }
          return new Response(GZIP_PAYLOAD, {
            status: 200,
            headers: { 'content-type': 'application/gzip' },
          });
        }

        return new Response('not found', { status: 404 });
      },
    });

    try {
      const origin = server.url.origin;
      const manifestUrl = `${origin}/cli/channels/stable/manifest.json`;
      const assetUrl = `${origin}/cli/channels/stable/example-cli-linux-x64.gz`;

      // 1-byte chunks are assembled into 2 opening magic bytes
      mode = 'chunked-1byte';
      const measured = await measureArtifactAsset(assetUrl);
      expect(measured.status).toBe(200);
      expect(Array.from(measured.headBytes)).toEqual([0x1f, 0x8b]);

      // Matching vs non-matching 503
      mode = 'unpublished-503';
      expect(
        await verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).toBe('unpublished');

      mode = 'other-503';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).rejects.toThrow(/manifest returned 503, expected 200/);

      // JSON asset, non-gzip asset, 404 asset fail closed naming linux-x64
      mode = 'json-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*JSON/);

      mode = 'non-gzip-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*50 4b/);

      mode = 'missing-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
        }),
      ).rejects.toThrow(/linux-x64.*404/);

      // Stalled manifest and stalled asset abort promptly under short timeouts
      mode = 'stall-manifest';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          manifestTimeoutMs: 50,
        }),
      ).rejects.toThrow(/failed to read manifest/);

      mode = 'stall-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          assetTimeoutMs: 50,
        }),
      ).rejects.toThrow(/failed to read archive/);

      // Probe lifecycle with publication hook
      let publishInvocations = 0;
      const channel: ReleaseArtifactChannel = defineReleaseArtifactChannel({
        id: 'cli',
        artifactName: 'example-cli',
        label: 'CLI',
        manifestUrl,
        readDeployedCommit: async () => shaV1,
        versionAt: async (sha) => (sha === shaV1 ? '1.0.0' : '1.1.0'),
        manualRecovery: 'bun run cli:publish',
        unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        trust: signing.trust,
        publication: {
          baseUrl: origin,
          distributionDir,
          command: ['bun', 'run', 'cli:publish'],
        },
      });

      const makeProbeContext = (
        sha: string,
        activation: ReleaseProbeContext['activation'],
      ): ReleaseProbeContext => ({
        sha,
        releaseRoot,
        stateRoot: root,
        environment: {},
        processBindings: {},
        activation,
        project: {
          ...portableProject,
          repositoryRoot: bareRepo,
        },
      });

      // Activation on lagged channel publishes and passes
      mode = 'published-v1';
      const probe = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        publish: async () => {
          publishInvocations += 1;
          mode = 'published-v2';
          return { kind: 'publish', reason: 'published 1.1.0' };
        },
      });
      expect(probe.phase).toBe('public');

      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000001',
          activationId: '00000000-0000-4000-8000-000000000002',
          sha: shaV2,
          purpose: 'activation',
        }),
      );
      expect(publishInvocations).toBe(1);
      expect(String(mode)).toBe('published-v2');

      // Rollback to older shaV1 neither publishes nor fails the newer v2 channel
      await probe.verify(
        makeProbeContext(shaV1, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000003',
          activationId: '00000000-0000-4000-8000-000000000004',
          sha: shaV1,
          purpose: 'rollback',
        }),
      );
      expect(publishInvocations).toBe(1);

      // Recovery, missing activation, and mismatched activation.sha do NOT publish
      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000005',
          activationId: '00000000-0000-4000-8000-000000000006',
          sha: shaV2,
          purpose: 'recovery',
        }),
      );
      await probe.verify(makeProbeContext(shaV2, null));
      await probe.verify(
        makeProbeContext(shaV2, {
          invocationId: null,
          attemptId: '00000000-0000-4000-8000-000000000007',
          activationId: '00000000-0000-4000-8000-000000000008',
          sha: shaV1,
          purpose: 'activation',
        }),
      );
      expect(publishInvocations).toBe(1);

      // Empty channel after activation publication fails explicitly
      mode = 'unpublished-503';
      const emptyAfterPublishProbe = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        publish: async () => ({ kind: 'publish', reason: 'noop' }),
      });
      await expect(
        emptyAfterPublishProbe.verify(
          makeProbeContext(shaV2, {
            invocationId: null,
            attemptId: '00000000-0000-4000-8000-000000000009',
            activationId: '00000000-0000-4000-8000-000000000010',
            sha: shaV2,
            purpose: 'activation',
          }),
        ),
      ).rejects.toThrow(/channel is empty after publication/);

      // A manifest the channel does not serve is refused, not read as empty
      await expect(
        verifyArtifactDelivery({
          manifestUrl: `${origin}/cli/channels/missing/manifest.json`,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: { status: 503, bodyIncludes: 'CLI_CHANNEL_UNPUBLISHED' },
        }),
      ).rejects.toThrow(/manifest returned 404, expected 200/);

      // One declared deadline covers the manifest and every asset together
      mode = 'stall-asset';
      await expect(
        verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          deadlineMs: 50,
        }),
      ).rejects.toThrow(/failed to read archive/);

      // The probe runs after the probes it names, and a failed publication names its recovery
      mode = 'published-v1';
      const ordered = createArtifactDeliveryProbe({
        id: 'cli-delivery',
        channel,
        dependsOn: ['public-api'],
        process: 'api',
        publish: async () => {
          throw new Error('publisher exited 1');
        },
      });
      expect(ordered.dependsOn).toEqual(['public-api']);
      expect(ordered.process).toBe('api');
      await expect(
        ordered.verify(
          makeProbeContext(shaV2, {
            invocationId: null,
            attemptId: '00000000-0000-4000-8000-000000000011',
            activationId: '00000000-0000-4000-8000-000000000012',
            sha: shaV2,
            purpose: 'activation',
          }),
        ),
      ).rejects.toThrow(
        `cli-delivery: publication of ${shaV2} failed; finish it with: bun run cli:publish`,
      );
    } finally {
      server.stop(true);
    }
  });
});
