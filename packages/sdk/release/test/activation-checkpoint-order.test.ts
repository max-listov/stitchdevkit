import { expect, mock, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { commitProcessActivation } from '../src/engine/stages/activation-commit.ts';
import {
  ProcessActivationIntentSchema,
  type ProcessActivationResult,
} from '../src/process/process-activation.ts';
import { createReleaseFixture } from './project-fixture.ts';

// Intercept the tested SDK's writer, even when the application has its own StitchKit.
const filesModule = Bun.resolveSync('stitchkit/files', devkitPackageRoot);
const { writeFileAtomic }: typeof import('stitchkit/files') = await loadOnDemand(
  () => import(filesModule),
);

test('parallel supervisor checkpoints cannot overwrite newer stop facts with a delayed old write', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(layout.releaseRoot, { recursive: true });
  await writeReleaseMetadata(
    layout,
    ReleaseMetadataSchema.parse({
      sha: fixture.sha,
      subject: 'checkpoint order control',
      runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
      preparedAt: new Date().toISOString(),
      previousSha: null,
      activatedAt: null,
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'checkpoint test', gates: [] },
    }),
  );
  const intent = ProcessActivationIntentSchema.parse({
    schemaVersion: 1,
    planDigest: '0'.repeat(64),
    selectedProcesses: [],
    actions: {},
    intendedBindings: {},
    previousBindings: {},
    before: {},
    createdAt: new Date().toISOString(),
  });
  const observed = (commandIssued: boolean): ProcessActivationResult => ({
    actions: {},
    after: {},
    observation: 'unknown',
    progress: {
      predecessorStop: 'attempted',
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    },
    operations: [
      { id: 'inspect', durationMs: 1 },
      {
        id: 'delete',
        durationMs: 1,
        stops: [
          {
            name: 'backend',
            wave: 0,
            pid: 100,
            startedAt: new Date().toISOString(),
            completedAt: null,
            exitCode: null,
            signal: null,
            status: 'unverified',
            commandIssued,
          },
        ],
      },
    ],
  });
  // alias: the import is a live binding, and mock.module below replaces it
  const original = writeFileAtomic;
  let writes = 0;
  let concurrent = 0;
  let maximumConcurrent = 0;
  mock.module(filesModule, () => ({
    async writeFileAtomic(...args: Parameters<typeof original>) {
      const ordinal = ++writes;
      concurrent++;
      maximumConcurrent = Math.max(maximumConcurrent, concurrent);
      try {
        // sleeps: delay the first atomic write to expose an older checkpoint overwriting a later one.
        if (ordinal === 1) await Bun.sleep(50);
        return await original(...args);
      } finally {
        concurrent--;
      }
    },
  }));
  try {
    await expect(
      commitProcessActivation({
        options: fixture.options,
        layout,
        intent,
        logOffsets: {},
        processOutputs: {},
        sameRelease: false,
        previouslyVerified: false,
        candidateRouteCheckpoints: [],
        routeComposition: null,
        isCurrentSwitched: () => false,
        async activate(checkpoint) {
          await Promise.all([checkpoint(observed(false)), checkpoint(observed(true))]);
          const saved = await readReleaseMetadata(layout);
          expect(saved.processActivation?.operations[1]?.stops?.[0]?.commandIssued).toBe(
            true,
          );
          throw new Error('supervisor failure after both checkpoints');
        },
      }),
    ).rejects.toThrow('supervisor failure after both checkpoints');
    expect(writes).toBe(3);
    expect(maximumConcurrent).toBe(1);
    expect(
      (await readReleaseMetadata(layout)).processActivation?.operations[1]?.stops?.[0]
        ?.commandIssued,
    ).toBe(true);
  } finally {
    mock.module(filesModule, () => ({ writeFileAtomic: original }));
  }
});
