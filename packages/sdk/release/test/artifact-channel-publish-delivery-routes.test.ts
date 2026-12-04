import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE,
  type CliDistributionUnavailableEvent,
  createCliDistributionRoutes,
} from 'stitchkit/cli/publish';
import { createHandler } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseArtifactChannel } from '../src/artifact-channel/contract.ts';
import {
  createArtifactDeliveryProbe,
  verifyArtifactDelivery,
} from '../src/artifact-channel/delivery.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import { readPublishedArtifact } from '../src/artifact-channel/manifest.ts';
import {
  createSignedManifest,
  createSigningPair,
  createSingleCommitRepoFixture,
} from './artifact-channel-delivery-helpers.ts';
import { portableProject } from './fixtures/portable-project.ts';

const temp = temporaryRoots();

describe('createCliDistributionRoutes delivery and fault controls', () => {
  test('stitchkit-cli-distribution preset matches live createCliDistributionRoutes empty 503 without copying prose', async () => {
    const root = await temp('artifact-stitchkit-routes-');
    const repo = path.join(root, 'repo');
    const emptyDistRoot = path.join(root, 'cli-dist');
    const headSha = await createSingleCommitRepoFixture(repo);
    await mkdir(emptyDistRoot, { recursive: true });

    const signing = createSigningPair();
    const rawRoutes = createCliDistributionRoutes({
      root: emptyDistRoot,
      name: 'example-cli',
      trust: signing.trust,
    });
    const handler = createHandler({ services: [], rawRoutes });
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => handler(request),
    });

    try {
      const manifestUrl = `${server.url.origin}/cli/channels/stable/manifest.json`;

      // Negative control: without unpublishedState, StitchKit's 503 is treated as an outage
      await expect(
        readPublishedArtifact(manifestUrl, {
          expectedName: 'example-cli',
          label: 'CLI',
        }),
      ).rejects.toThrow(/manifest unavailable: HTTP 503/);

      // Positive controls: named preset matches real createCliDistributionRoutes across read, gate, and delivery probe
      expect(
        await readPublishedArtifact(manifestUrl, {
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
        }),
      ).toBeNull();

      const gate = await runArtifactPublicationGate(
        defineReleaseArtifactChannel({
          id: 'cli',
          artifactName: 'example-cli',
          label: 'CLI',
          manifestUrl,
          readDeployedCommit: async () => headSha,
          versionAt: async () => '1.0.0',
          manualRecovery: 'bun run cli:publish',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: signing.trust,
        }),
        { repositoryRoot: repo, stdout: () => {}, stderr: () => {} },
      );
      expect(gate.ok).toBe(true);
      expect(gate.channels[0]?.message).toContain('channel is empty');

      expect(
        await verifyArtifactDelivery({
          manifestUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: signing.trust,
        }),
      ).toBe('unpublished');

      // Negative control: unrelated 503 body still fails under the preset
      await expect(
        verifyArtifactDelivery({
          manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
          fetch: async () => new Response('upstream overloaded', { status: 503 }),
        }),
      ).rejects.toThrow(/manifest returned 503, expected 200/);

      // Probe-level unpublishedState: null fails closed on 503 even when the channel declares the preset
      const strictProbe = createArtifactDeliveryProbe({
        id: 'cli-delivery-strict',
        channel: defineReleaseArtifactChannel({
          id: 'cli',
          artifactName: 'example-cli',
          label: 'CLI',
          manifestUrl,
          readDeployedCommit: async () => headSha,
          versionAt: async () => '1.0.0',
          manualRecovery: 'bun run cli:publish',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: signing.trust,
        }),
        unpublishedState: null,
      });
      await expect(
        strictProbe.verify({
          sha: headSha,
          releaseRoot: root,
          stateRoot: root,
          environment: {},
          processBindings: {},
          activation: null,
          project: { ...portableProject, repositoryRoot: repo },
        }),
      ).rejects.toThrow(/manifest returned 503, expected 200/);

      // Tampered manifest is rejected BEFORE issuing any asset fetches (no pre-verification SSRF)
      let assetFetches = 0;
      const tamperedManifest = {
        ...createSignedManifest(server.url.origin, '1.0.0', headSha, signing),
        version: '9.9.9',
      };
      await expect(
        verifyArtifactDelivery({
          manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
          expectedName: 'example-cli',
          label: 'CLI',
          trust: signing.trust,
          fetch: async (input) => {
            const url = typeof input === 'string' ? input : input.toString();
            if (url.endsWith('/manifest.json')) {
              return new Response(JSON.stringify(tamperedManifest), { status: 200 });
            }
            assetFetches += 1;
            return new Response('should never be fetched', { status: 500 });
          },
        }),
      ).rejects.toThrow(/manifest signature rejected/);
      expect(assetFetches).toBe(0);

      // Oversized manifest body (> 256 KiB) refuses before parsing
      await expect(
        verifyArtifactDelivery({
          manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
          expectedName: 'example-cli',
          label: 'CLI',
          fetch: async () => new Response('x'.repeat(260 * 1024), { status: 200 }),
        }),
      ).rejects.toThrow(/failed to read manifest/);

      // Negative control: a headerless 503 carrying the unpublished body text still fails closed
      await expect(
        readPublishedArtifact(
          'https://api.example.com/cli/channels/stable/manifest.json',
          {
            expectedName: 'example-cli',
            label: 'CLI',
            unpublishedState: 'stitchkit-cli-distribution',
            fetch: async () =>
              new Response(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.body, { status: 503 }),
          },
        ),
      ).rejects.toThrow(/manifest unavailable: HTTP 503/);
      await expect(
        verifyArtifactDelivery({
          manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
          fetch: async () =>
            new Response(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.body, { status: 503 }),
        }),
      ).rejects.toThrow(/manifest returned 503, expected 200/);
    } finally {
      server.stop(true);
    }
  });

  test('live createCliDistributionRoutes: missing passes as unpublished while untrusted-signature, invalid-manifest, empty-trust-root and unconfigured-root fail closed', async () => {
    const root = await temp('artifact-stitchkit-faults-');
    const repo = path.join(root, 'repo');
    const headSha = await createSingleCommitRepoFixture(repo);

    const trustedSigning = createSigningPair();
    const foreignSigning = createSigningPair();

    const missingRoot = path.join(root, 'missing-dist');
    const untrustedRoot = path.join(root, 'untrusted-dist');
    const invalidRoot = path.join(root, 'invalid-dist');
    const emptyTrustRoot = path.join(root, 'empty-trust-dist');
    await mkdir(missingRoot, { recursive: true });
    await mkdir(path.join(untrustedRoot, 'channels/stable'), { recursive: true });
    await mkdir(path.join(invalidRoot, 'channels/stable'), { recursive: true });
    await mkdir(emptyTrustRoot, { recursive: true });

    // Write a manifest signed by an untrusted key under untrustedRoot
    const untrustedManifest = createSignedManifest(
      'https://api.example.com',
      '1.0.0',
      headSha,
      foreignSigning,
    );
    await writeFile(
      path.join(untrustedRoot, 'channels/stable/manifest.json'),
      JSON.stringify(untrustedManifest),
    );

    // Write corrupt JSON under invalidRoot
    await writeFile(
      path.join(invalidRoot, 'channels/stable/manifest.json'),
      '{not-valid-json',
    );

    const reasonsByCase = new Map<string, CliDistributionUnavailableEvent['reason'][]>();
    const recordReason =
      (caseName: string) => (event: CliDistributionUnavailableEvent) => {
        const list = reasonsByCase.get(caseName) ?? [];
        list.push(event.reason);
        reasonsByCase.set(caseName, list);
      };

    const handler = createHandler({
      services: [],
      rawRoutes: [
        ...createCliDistributionRoutes({
          basePath: '/missing',
          root: missingRoot,
          name: 'example-cli',
          trust: trustedSigning.trust,
          onUnavailable: recordReason('missing'),
        }),
        ...createCliDistributionRoutes({
          basePath: '/untrusted',
          root: untrustedRoot,
          name: 'example-cli',
          trust: trustedSigning.trust,
          onUnavailable: recordReason('untrusted-signature'),
        }),
        ...createCliDistributionRoutes({
          basePath: '/invalid',
          root: invalidRoot,
          name: 'example-cli',
          trust: trustedSigning.trust,
          onUnavailable: recordReason('invalid-manifest'),
        }),
        ...createCliDistributionRoutes({
          basePath: '/empty-trust',
          root: emptyTrustRoot,
          name: 'example-cli',
          trust: { keys: {} },
          onUnavailable: recordReason('empty-trust-root'),
        }),
        ...createCliDistributionRoutes({
          basePath: '/unconfigured',
          root: undefined,
          name: 'example-cli',
          trust: trustedSigning.trust,
          onUnavailable: recordReason('unconfigured-root'),
        }),
      ],
    });

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => handler(request),
    });

    try {
      const origin = server.url.origin;
      const makeLiveChannel = (manifestUrl: string) =>
        defineReleaseArtifactChannel({
          id: 'cli',
          artifactName: 'example-cli',
          label: 'CLI',
          manifestUrl,
          readDeployedCommit: async () => headSha,
          versionAt: async () => '1.0.0',
          manualRecovery: 'bun run cli:publish',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: trustedSigning.trust,
        });

      // Positive control: genuine `missing` returns unpublished header and passes all three entrypoints
      const missingUrl = `${origin}/missing/channels/stable/manifest.json`;
      expect(
        await readPublishedArtifact(missingUrl, {
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: trustedSigning.trust,
        }),
      ).toBeNull();
      const missingGate = await runArtifactPublicationGate(makeLiveChannel(missingUrl), {
        repositoryRoot: repo,
        stdout: () => {},
        stderr: () => {},
      });
      expect(missingGate.ok).toBe(true);
      expect(missingGate.channels[0]?.message).toContain('channel is empty');
      expect(
        await verifyArtifactDelivery({
          manifestUrl: missingUrl,
          expectedName: 'example-cli',
          label: 'CLI',
          unpublishedState: 'stitchkit-cli-distribution',
          trust: trustedSigning.trust,
        }),
      ).toBe('unpublished');
      expect(reasonsByCase.get('missing')).toEqual(['missing', 'missing', 'missing']);

      // Negative controls: all four fault 503 reasons MUST fail closed across read, gate and delivery
      const faultCases: readonly {
        readonly name:
          | 'untrusted-signature'
          | 'invalid-manifest'
          | 'empty-trust-root'
          | 'unconfigured-root';
        readonly basePath: string;
      }[] = [
        { name: 'untrusted-signature', basePath: '/untrusted' },
        { name: 'invalid-manifest', basePath: '/invalid' },
        { name: 'empty-trust-root', basePath: '/empty-trust' },
        { name: 'unconfigured-root', basePath: '/unconfigured' },
      ];

      for (const fault of faultCases) {
        const faultUrl = `${origin}${fault.basePath}/channels/stable/manifest.json`;

        // Direct HTTP inspection confirms StitchKit emitted 503 unavailable (not unpublished)
        const raw = await fetch(faultUrl);
        expect(raw.status, fault.name).toBe(503);
        expect(
          raw.headers.get(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header),
          fault.name,
        ).toBe('unavailable');
        await raw.body?.cancel();

        await expect(
          readPublishedArtifact(faultUrl, {
            expectedName: 'example-cli',
            label: 'CLI',
            unpublishedState: 'stitchkit-cli-distribution',
            trust: trustedSigning.trust,
          }),
        ).rejects.toThrow(/manifest unavailable: HTTP 503/);

        const gate = await runArtifactPublicationGate(makeLiveChannel(faultUrl), {
          repositoryRoot: repo,
          stdout: () => {},
          stderr: () => {},
        });
        expect(gate.ok, fault.name).toBe(false);
        expect(gate.channels[0]?.message, fault.name).toContain('HTTP 503');

        await expect(
          verifyArtifactDelivery({
            manifestUrl: faultUrl,
            expectedName: 'example-cli',
            label: 'CLI',
            unpublishedState: 'stitchkit-cli-distribution',
            trust: trustedSigning.trust,
          }),
        ).rejects.toThrow(/manifest returned 503, expected 200/);

        expect(reasonsByCase.get(fault.name), fault.name).toEqual([
          fault.name,
          fault.name,
          fault.name,
          fault.name,
        ]);
      }
    } finally {
      server.stop(true);
    }
  });
});
