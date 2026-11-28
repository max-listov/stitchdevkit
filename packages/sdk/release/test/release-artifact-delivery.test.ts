import { describe, expect, spyOn, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import {
  BUILD_RESOURCE_POLICY_FILE,
  BuildResourcePolicySchema,
} from '../src/build/build-resource-policy.ts';
import { resolveBuildInputFingerprints } from '../src/engine/build-inputs.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
  readArtifactGateReceipt,
  readReleaseArtifactManifest,
} from '../src/engine/release-artifact.ts';
import { withReleaseDiskClaimLifecycle } from '../src/engine/release-disk-reservation.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'a'.repeat(40),
    buildInputFingerprints: { lockfile: 'f'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

/**
 * The half that made hermeticity a claim about a library.
 *
 * The build ran twice — proven on one machine, shipped, built again on
 * production — so production served a second, unproven build while the evidence
 * belonged to bytes that were not there.
 */
describe('a candidate prepared from an artifact', () => {
  test('runs no install, generation, gate or build, and lands the exact bytes', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );

    /* Build once, on the first node. */
    await prepareRelease(builder.options);
    const builtLayout = createReleaseLayout(builder.options);
    const built = await readFile(
      path.join(builtLayout.releaseRoot, 'build-output'),
      'utf8',
    );
    /*
     * Packed under the identity the receiving node will compute, because that
     * is the whole contract: an artifact is adopted when it came from the
     * revision and the declared inputs that were asked for. This test used to
     * pack under a constant that matched neither, and passed — which is exactly
     * the hole the identity check closes.
     */
    const receiverOptions = ReleaseOptionsSchema.parse(receiver.options);
    const carried = computeArtifactIdentity({
      release: computeReleaseIdentity({
        sha: receiverOptions.sha,
        buildInputFingerprints: await resolveBuildInputFingerprints(receiverOptions, {
          allowPendingContent: true,
        }),
      }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    await packReleaseArtifact({
      identity: carried,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });

    /*
     * Prepare on the second node from those bytes. Its build and its gate throw
     * if they are called, so the assertion is not "the output looks right" but
     * "nothing built it here".
     */
    const commands = receiver.options.project.componentCommands;
    if (!commands) throw new Error('fixture declares component commands');
    const gate = commands.gates['fixture-gate'];
    if (!gate) throw new Error('fixture declares one gate');
    const receiverProject = {
      ...receiver.options.project,
      commands: {
        ...receiver.options.project.commands,
        install: {
          executable: 'bun',
          args: ['-e', 'process.exit(17)'],
          buildResourceLimits: { memoryMb: 512 },
        },
        generate: { executable: 'bun', args: ['-e', 'process.exit(17)'] },
      },
      componentCommands: {
        ...commands,
        gates: {
          ...commands.gates,
          'fixture-gate': {
            ...gate,
            executable: 'bun',
            args: ['-e', 'process.exit(17)'],
          },
        },
        builds: {
          'fixture-build': { executable: 'bun', args: ['-e', 'process.exit(17)'] },
        },
      },
    };
    await syncSource(receiver.options);
    const preparation = await prepareRelease(
      ReleaseOptionsSchema.parse({
        ...receiver.options,
        project: receiverProject,
        releaseArtifact: artifactRoot,
      }),
    );
    expect(preparation.coldPrepare).toBe(false);
    expect(preparation.prepareCache).toBeNull();
    expect(preparation.gateCaches).toEqual([]);
    expect(preparation.buildCaches).toEqual([]);
    expect(preparation.operations.map((operation) => operation.id)).not.toContain(
      'install',
    );

    const receivedLayout = createReleaseLayout(receiver.options);
    expect(
      await readFile(path.join(receivedLayout.releaseRoot, 'build-output'), 'utf8'),
    ).toBe(built);
    /* The evidence says which bytes were activated, not merely that a release ran. */
    const manifest = await readReleaseArtifactManifest(artifactRoot);
    expect(manifest.identity.digest).toBe(carried.digest);

    /*
     * And it says where the gates ran. This used to read `mode: 'executed'`
     * with an empty gate list, which is a claim about a run the record does not
     * contain — indistinguishable afterwards from a release where they did run.
     */
    const evidence = (await readReleaseMetadata(receivedLayout)).gateEvidence;
    expect(evidence).toMatchObject({
      mode: 'artifact-receipt',
      gates: ['fixture-gate'],
      artifactDigest: carried.digest,
    });
    if (evidence?.mode !== 'artifact-receipt') throw new Error('unreachable');
    expect(evidence.ranOn.runtimeVersion).toBe(`bun-${Bun.version}`);
    expect(evidence.reason).toContain('1 gate(s) passed');
  }, 180_000);

  /*
   * The receipt names what the producer ran, and the node plans from its own committed configuration.
   * An artifact gated by fewer gates than the node plans is not accepted on less proof than the node
   * asks of every other release; one gated by the whole project gate covers any plan.
   */
  test('refuses an artifact gated by fewer gates than the node plans', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await prepareRelease(builder.options);
    const receiverOptions = ReleaseOptionsSchema.parse(receiver.options);
    const carried = computeArtifactIdentity({
      release: computeReleaseIdentity({
        sha: receiverOptions.sha,
        buildInputFingerprints: await resolveBuildInputFingerprints(receiverOptions, {
          allowPendingContent: true,
        }),
      }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    const builtRoot = createReleaseLayout(builder.options).releaseRoot;
    expect(receiverOptions.plan?.gates).toEqual(['fixture-gate']);
    const commands = builder.options.project.componentCommands;
    const gate = commands?.gates['fixture-gate'];
    const plan = builder.options.plan;
    if (!commands || !gate || !plan) throw new Error('fixture declares one gated plan');
    await packReleaseArtifact({
      identity: carried,
      artifactRoot,
      /* The producer really ran a gate, and not the one the node's plan names. */
      gates: await executedGatesFor({
        project: {
          ...builder.options.project,
          componentCommands: { ...commands, gates: { 'unplanned-gate': gate } },
        },
        releaseRoot: builtRoot,
        plan: { ...plan, gates: ['unplanned-gate'] },
      }),
    });
    expect((await readArtifactGateReceipt(artifactRoot))?.gates).toEqual([
      'unplanned-gate',
    ]);
    await syncSource(receiver.options);
    await expect(
      prepareRelease(
        ReleaseOptionsSchema.parse({
          ...receiver.options,
          releaseArtifact: artifactRoot,
        }),
      ),
    ).rejects.toThrow(
      'release-artifact-refused: artifact-gates-missing: the artifact was gated by unplanned-gate and this release plans fixture-gate as well',
    );
  }, 180_000);

  /*
   * A node keeps a floor of free disk for every release, declared beside its profile. An artifact
   * delivery runs no build and so is given no build-resource context; the floor was read from that
   * context, and the one release path a receiving host takes was the one that never asked for it.
   * With no serving release to measure against the verdict is "proceeding unjudged", and the line that
   * says so names the floor, which is how a first delivery shows that the floor was asked.
   */
  test("asks the node's free-space floor although it runs no build", async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await prepareRelease(builder.options);
    const receiverOptions = ReleaseOptionsSchema.parse(receiver.options);
    await packReleaseArtifact({
      identity: computeArtifactIdentity({
        release: computeReleaseIdentity({
          sha: receiverOptions.sha,
          buildInputFingerprints: await resolveBuildInputFingerprints(receiverOptions, {
            allowPendingContent: true,
          }),
        }),
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    await syncSource(receiver.options);
    if (!receiverOptions.nodeProfileFile)
      throw new Error('fixture declares a node profile');
    await writeFile(
      path.join(
        path.dirname(receiverOptions.nodeProfileFile),
        BUILD_RESOURCE_POLICY_FILE,
      ),
      JSON.stringify(
        BuildResourcePolicySchema.parse({
          memoryMb: 512,
          servingMemoryMb: 512,
          cpuPercent: 100,
          tasksMax: 32,
          waitSeconds: 1,
          runSeconds: 1,
          /* Small on purpose: the verdict must not depend on how full this machine's disk is. */
          releaseFloorBytes: 1_000_000,
          defaultClass: 'small',
          classes: { small: { memoryMb: 512, cpuPercent: 100, tasksMax: 32, slots: 1 } },
        }),
      ),
    );
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
      lines.push(data.join(' '));
    });
    try {
      await withReleaseDiskClaimLifecycle(() =>
        prepareRelease(
          ReleaseOptionsSchema.parse({
            ...receiver.options,
            releaseArtifact: artifactRoot,
            nodeStateRoot: path.join(receiver.root, 'node-state'),
          }),
        ),
      );
    } finally {
      log.mockRestore();
    }
    /* A first release has no serving one to measure, and an artifact needs none: it states its bytes. */
    expect(lines.join('\n')).toContain('release-tree inventory: stated by the artifact');
    expect(lines.join('\n')).toContain('leaving at least 0.00 GB');
  }, 180_000);

  test('refuses bytes that changed on the way and never touches the candidate', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await prepareRelease(builder.options);
    await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    await writeFile(path.join(artifactRoot, 'build-output'), 'tampered\n');

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot: createReleaseLayout(receiver.options).releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
    });

    expect(verdict).toMatchObject({ status: 'refused', reason: 'digest-mismatch' });
  }, 180_000);

  test('refuses an artifact built for another platform', async () => {
    const builder = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await prepareRelease(builder.options);
    await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot: createReleaseLayout(builder.options).releaseRoot,
      platform: 'plan9',
      arch: 'sparc',
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
    });

    expect(verdict).toMatchObject({ status: 'refused', reason: 'platform-mismatch' });
  }, 180_000);

  test('producer execution provenance does not borrow the target platform', async () => {
    const builder = await createReleaseFixture();
    await prepareRelease(builder.options);
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    const target = computeArtifactIdentity({
      release: identity.release,
      platform: 'plan9',
      arch: 'sparc',
      runtimeVersion: 'target-runtime',
    });
    await packReleaseArtifact({
      identity: target,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    expect((await readReleaseArtifactManifest(artifactRoot)).identity).toEqual(target);
    expect((await readArtifactGateReceipt(artifactRoot))?.ranOn).toEqual({
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
  }, 180_000);

  test('foreign artifact preflight refuses before the candidate is created or install runs', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    await prepareRelease(builder.options);
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    await syncSource(receiver.options);
    const options = ReleaseOptionsSchema.parse({
      ...receiver.options,
      releaseArtifact: artifactRoot,
      project: {
        ...receiver.options.project,
        commands: {
          ...receiver.options.project.commands,
          install: { executable: 'bun', args: ['-e', 'process.exit(17)'] },
        },
      },
    });
    await expect(prepareRelease(options)).rejects.toThrow('release-identity-mismatch');
    expect(
      await readdir(createReleaseLayout(options).releaseRoot).catch(() => null),
    ).toBeNull();
  }, 180_000);

  test('names an output the candidate never produced', async () => {
    const builder = await createReleaseFixture();
    await prepareRelease(builder.options);

    await expect(
      packReleaseArtifact({
        identity,
        artifactRoot: path.join(
          await tempRoot('stitchdevkit-release-artifact-'),
          'artifact',
        ),
        gates: await executedGatesFor({
          outputs: ['build-output', 'never-built'],
          project: builder.options.project,
          releaseRoot: createReleaseLayout(builder.options).releaseRoot,
          plan: builder.options.plan,
        }),
      }),
    ).rejects.toThrow(/release-artifact-output-missing: never-built/);
  }, 180_000);

  test('carries a manifest that describes exactly what travelled', async () => {
    const builder = await createReleaseFixture();
    const artifactRoot = path.join(
      await tempRoot('stitchdevkit-release-artifact-'),
      'artifact',
    );
    await prepareRelease(builder.options);

    const packed = await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });

    expect(await readReleaseArtifactManifest(artifactRoot)).toEqual(packed);
    expect(packed.files.map((file) => file.path)).toEqual(['build-output']);
    expect(packed.identity.digest).toBe(identity.digest);
  }, 180_000);
});
