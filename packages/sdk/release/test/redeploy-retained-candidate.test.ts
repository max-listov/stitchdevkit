import { describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { ReleaseGateCommandSchema } from '../src/contract/commands.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { validateRehearsalReceipt } from '../src/engine/rehearsal-receipt.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import {
  initializeProductReleaseRegistry,
  readProductReleaseRegistryState,
} from '../src/product/product-release-registry.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function commitVersion(root: string, version: string): Promise<string> {
  const manifest: object = await Bun.file(path.join(root, 'package.json')).json();
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({
      ...manifest,
      version,
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await Bun.write(
    path.join(root, 'CHANGELOG.md'),
    `## ${version}\n\nDeliver verified release ${version} for the fixture application.\n`,
  );
  await git(root, 'add', 'package.json', 'CHANGELOG.md');
  await git(root, 'commit', '-m', `release ${version}`);
  await git(root, 'tag', `v${version}`);
  await git(root, 'push', 'origin', 'main', `v${version}`);
  return git(root, 'rev-parse', 'HEAD');
}

async function createRetainedCandidateHarness(databaseGateScript?: string) {
  const fixture = await manifestReleaseFixture();
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);

  if (databaseGateScript) {
    await Bun.write(
      path.join(fixture.publisherRoot, 'scripts/db-gate.ts'),
      databaseGateScript,
    );
    await git(fixture.publisherRoot, 'add', 'scripts/db-gate.ts');
  }

  let failActivationForSha: string | null = null;
  const supervisor = fixture.project.processSupervisor;
  const baseCommands = fixture.project.componentCommands;
  if (!baseCommands) throw new Error('missing fixture component commands');

  const productRelease = {
    unit: ReleaseUnitSchema.parse({
      id: 'fixture',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['scripts', 'bun.lock'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
    }),
    registryFile,
    target: 'linux-x64',
  };

  const componentCommands = databaseGateScript
    ? {
        builds: baseCommands.builds,
        gates: {
          ...baseCommands.gates,
          'db-gate': ReleaseGateCommandSchema.parse({
            executable: 'bun',
            args: ['scripts/db-gate.ts'],
            phase: 'validate',
            dependsOn: ['fixture-gate'],
            reads: ['database'],
          }),
        },
      }
    : baseCommands;

  const project = boundReleaseProject({
    ...fixture.project,
    retainedReleases: 3,
    productRelease,
    componentCommands,
    processSupervisor: {
      ...supervisor,
      async activate(context, activationInput) {
        if (activationInput.bindings['fixture-api']?.sha === failActivationForSha) {
          failActivationForSha = null;
          throw new ProcessActivationFailure('simulated pre-start activation failure', {
            actions: {},
            after: {},
            observation: 'complete',
            servingGeneration: 'previous',
            progress: {
              candidateStart: 'not-attempted',
              currentSwitch: 'not-attempted',
              activationCompleted: false,
            },
          });
        }
        return supervisor.activate(context, activationInput);
      },
    },
  });

  const plan = ComponentReleasePlanSchema.parse({
    ...fixture.options.plan,
    gates: databaseGateScript ? ['fixture-gate', 'db-gate'] : ['fixture-gate'],
    probes: ['health'],
  });

  const optionsFor = (
    sha: string,
    command: 'bootstrap' | 'auto' | 'rehearse' | 'deploy' = 'auto',
  ) =>
    ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan,
      command,
      sha,
      invocationId: crypto.randomUUID(),
    });

  return {
    fixture,
    registryFile,
    optionsFor,
    failNextActivation(sha: string) {
      failActivationForSha = sha;
    },
  };
}

function resignReceipt(
  receipt: ReturnType<typeof RehearsalReceiptSchema.parse>,
  patch: Partial<ReturnType<typeof RehearsalReceiptSchema.parse>>,
) {
  const { candidateDigest: _ignored, ...rest } = { ...receipt, ...patch };
  return RehearsalReceiptSchema.parse({
    ...rest,
    candidateDigest: canonicalDigest(rest),
  });
}

describe('redeploy retained candidate after failed activation', () => {
  test('reuses retained candidate after database-gates and failed activate, resets attempt gate evidence on retry failure, then verifies and seals', async () => {
    const dbGateFlagFile = 'db-gate-should-fail';
    const harness = await createRetainedCandidateHarness(
      [
        "import { existsSync } from 'node:fs';",
        "import path from 'node:path';",
        `const marker = path.resolve(process.cwd(), '../../${dbGateFlagFile}');`,
        "if (existsSync(marker)) { console.error('simulated db-gate failure'); process.exit(1); }",
      ].join('\n'),
    );

    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);

    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );
    const v2Layout = createReleaseLayout(v2Options);
    expect(await getActiveReleaseSha(v2Layout)).toBe(v1Sha);

    const metadataAfterAttempt1 = await readReleaseMetadata(v2Layout);
    const receiptAfterAttempt1 = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(v2Layout.rehearsalReceiptPath, 'utf8')),
    );
    if (
      metadataAfterAttempt1.gateEvidence.mode !== 'executed' ||
      receiptAfterAttempt1.gateEvidence.mode !== 'executed'
    ) {
      throw new Error('expected executed gate evidence');
    }
    expect(metadataAfterAttempt1.gateEvidence.databaseGates).toEqual(['db-gate']);
    expect(receiptAfterAttempt1.gateEvidence.databaseGates).toEqual([]);

    const flagPath = path.join(harness.fixture.runtimeRoot, dbGateFlagFile);
    await Bun.write(flagPath, 'fail');
    await expect(runRelease(harness.optionsFor(v2Sha, 'auto'))).rejects.toThrow();
    const attempt2 = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(v2Layout.attemptReportPath, 'utf8')),
    );
    expect(attempt2.candidateReused).toBeTrue();
    expect(attempt2.candidateSealReused).toBeTrue();
    if (attempt2.gateEvidence?.mode !== 'executed') {
      throw new Error('expected executed gate evidence in attempt 2');
    }
    expect(attempt2.gateEvidence.databaseGates).toEqual([]);
    await rm(flagPath, { force: true });

    await runRelease(harness.optionsFor(v2Sha, 'auto'));
    expect(await getActiveReleaseSha(v2Layout)).toBe(v2Sha);
    const attempt3 = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(v2Layout.attemptReportPath, 'utf8')),
    );
    expect(attempt3.candidateReused).toBeTrue();
    expect(attempt3.candidateSealReused).toBeTrue();
    if (attempt3.gateEvidence?.mode !== 'executed') {
      throw new Error('expected executed gate evidence in attempt 3');
    }
    expect(attempt3.gateEvidence.databaseGates).toEqual(['db-gate']);

    const stateAfterSuccess = await readProductReleaseRegistryState(harness.registryFile);
    if (stateAfterSuccess.status !== 'ok') throw new Error(stateAfterSuccess.reason);
    expect(stateAfterSuccess.unverifiedTargets).toEqual([]);
    const rawRegistry = JSON.parse(await readFile(harness.registryFile, 'utf8'));
    expect('unverifiedTargets' in rawRegistry).toBeFalse();
  }, 120_000);

  test('validateRehearsalReceipt rejects tampered gates, undeclared databaseGates, and changed non-empty receipt databaseGates', async () => {
    const harness = await createRetainedCandidateHarness('process.exit(0);\n');
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);
    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );

    const layout = createReleaseLayout(v2Options);
    const originalMetadata = await readReleaseMetadata(layout);
    const originalReceipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    const deployOptions = (digest: string) =>
      ReleaseOptionsSchema.parse({
        ...v2Options,
        command: 'deploy',
        candidateDigest: digest,
      });

    await expect(
      validateRehearsalReceipt(deployOptions(originalReceipt.candidateDigest)),
    ).resolves.toBeDefined();

    if (originalMetadata.gateEvidence.mode !== 'executed') {
      throw new Error('expected executed gate evidence');
    }

    await writeReleaseMetadata(layout, {
      ...originalMetadata,
      gateEvidence: {
        ...originalMetadata.gateEvidence,
        gates: ['fixture-gate', 'tampered-gate'],
      },
    });
    await expect(
      validateRehearsalReceipt(deployOptions(originalReceipt.candidateDigest)),
    ).rejects.toThrow('Candidate gate evidence mismatch');

    await writeReleaseMetadata(layout, {
      ...originalMetadata,
      gateEvidence: {
        ...originalMetadata.gateEvidence,
        reason: 'tampered reason',
      },
    });
    await expect(
      validateRehearsalReceipt(deployOptions(originalReceipt.candidateDigest)),
    ).rejects.toThrow('Candidate gate evidence mismatch');

    await writeReleaseMetadata(layout, {
      ...originalMetadata,
      gateEvidence: {
        ...originalMetadata.gateEvidence,
        databaseGates: ['db-gate', 'undeclared-db-gate'],
      },
    });
    await expect(
      validateRehearsalReceipt(deployOptions(originalReceipt.candidateDigest)),
    ).rejects.toThrow('Candidate gate evidence mismatch');

    if (originalReceipt.gateEvidence.mode !== 'executed') {
      throw new Error('expected executed receipt gate evidence');
    }
    const receiptWithDbGates = resignReceipt(originalReceipt, {
      gateEvidence: {
        ...originalReceipt.gateEvidence,
        databaseGates: ['db-gate'],
      },
    });
    await Bun.write(
      layout.rehearsalReceiptPath,
      `${JSON.stringify(receiptWithDbGates, null, 2)}\n`,
    );
    await writeReleaseMetadata(layout, {
      ...originalMetadata,
      gateEvidence: {
        ...originalMetadata.gateEvidence,
        databaseGates: [],
      },
    });
    await expect(
      validateRehearsalReceipt(deployOptions(receiptWithDbGates.candidateDigest)),
    ).rejects.toThrow('Candidate gate evidence mismatch');
  }, 120_000);

  test('re-sealing an expired receipt after database-gates clears databaseGates in the new receipt and attempt evidence', async () => {
    const dbGateFlagFile = 'reseal-db-gate-should-fail';
    const harness = await createRetainedCandidateHarness(
      [
        "import { existsSync } from 'node:fs';",
        "import path from 'node:path';",
        `const marker = path.resolve(process.cwd(), '../../${dbGateFlagFile}');`,
        "if (existsSync(marker)) { console.error('simulated db-gate failure after reseal'); process.exit(1); }",
      ].join('\n'),
    );

    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);
    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );

    const layout = createReleaseLayout(v2Options);
    const originalReceipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    const expiredReceipt = resignReceipt(originalReceipt, {
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await Bun.write(
      layout.rehearsalReceiptPath,
      `${JSON.stringify(expiredReceipt, null, 2)}\n`,
    );

    /* Attempt 2 re-seals cleanly, writes databaseGates: [] to the new receipt, then fails db-gate without leaking Attempt 1's db-gate. */
    const flagPath = path.join(harness.fixture.runtimeRoot, dbGateFlagFile);
    await Bun.write(flagPath, 'fail');
    await expect(runRelease(harness.optionsFor(v2Sha, 'auto'))).rejects.toThrow();

    const resealedReceipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    expect(resealedReceipt.candidateDigest).not.toBe(expiredReceipt.candidateDigest);
    if (resealedReceipt.gateEvidence.mode !== 'executed') {
      throw new Error('expected executed resealed receipt gate evidence');
    }
    expect(resealedReceipt.gateEvidence.databaseGates).toEqual([]);

    const attempt2 = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt2.candidateReused).toBeTrue();
    expect(attempt2.candidateSealReused).toBeFalse();
    if (attempt2.gateEvidence?.mode !== 'executed') {
      throw new Error('expected executed attempt 2 gate evidence');
    }
    expect(attempt2.gateEvidence.databaseGates).toEqual([]);

    /* Attempt 3 succeeds with db-gate passing. */
    await rm(flagPath, { force: true });
    await runRelease(harness.optionsFor(v2Sha, 'auto'));
    expect(await getActiveReleaseSha(layout)).toBe(v2Sha);
  }, 120_000);

  test('refuses to re-seal an expired receipt when outputTrees or candidateDigest were tampered', async () => {
    const harness = await createRetainedCandidateHarness();
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const rehearseOptions = harness.optionsFor(v2Sha, 'rehearse');
    await runRelease(rehearseOptions);

    const layout = createReleaseLayout(rehearseOptions);
    const originalReceipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );

    /* Negative control 1: expired receipt whose candidateDigest checksum is tampered. */
    const corruptedDigestReceipt = {
      ...originalReceipt,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      candidateDigest: 'f'.repeat(64),
    };
    await Bun.write(
      layout.rehearsalReceiptPath,
      `${JSON.stringify(corruptedDigestReceipt, null, 2)}\n`,
    );
    await expect(runRelease(harness.optionsFor(v2Sha, 'auto'))).rejects.toThrow(
      'Candidate receipt checksum mismatch',
    );
    expect(await getActiveReleaseSha(layout)).toBe(v1Sha);

    /* Negative control 2: validly expired receipt, but candidate build output bytes were tampered on disk. */
    const expiredReceipt = resignReceipt(originalReceipt, {
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await Bun.write(
      layout.rehearsalReceiptPath,
      `${JSON.stringify(expiredReceipt, null, 2)}\n`,
    );
    await Bun.write(path.join(layout.releaseRoot, 'build-output'), 'tampered-bytes\n');

    await expect(runRelease(harness.optionsFor(v2Sha, 'auto'))).rejects.toThrow(
      'Candidate component outputs changed after rehearsal',
    );
    expect(await getActiveReleaseSha(layout)).toBe(v1Sha);
    const receiptStillUntouched = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    expect(receiptStillUntouched.candidateDigest).toBe(expiredReceipt.candidateDigest);
  }, 120_000);

  test('rehearse on a retained candidate resets prior databaseGates in rehearsal-receipt.json and failed deploy does not leak them', async () => {
    const dbGateFlagFile = 'rehearse-db-gate-should-fail';
    const harness = await createRetainedCandidateHarness(
      [
        "import { existsSync } from 'node:fs';",
        "import path from 'node:path';",
        `const marker = path.resolve(process.cwd(), '../../${dbGateFlagFile}');`,
        "if (existsSync(marker)) { console.error('simulated deploy db-gate failure'); process.exit(1); }",
      ].join('\n'),
    );

    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    /* Attempt 1 runs db-gate (recording databaseGates: ['db-gate'] in .release.json) then fails activate. */
    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2AutoOptions = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);
    await expect(runRelease(v2AutoOptions)).rejects.toThrow(
      'simulated pre-start activation failure',
    );
    const layout = createReleaseLayout(v2AutoOptions);
    const metadataBeforeRehearse = await readReleaseMetadata(layout);
    if (metadataBeforeRehearse.gateEvidence.mode !== 'executed') {
      throw new Error('expected executed metadata gate evidence');
    }
    expect(metadataBeforeRehearse.gateEvidence.databaseGates).toEqual(['db-gate']);

    /* Rehearse on the retained candidate must seal with databaseGates: []. */
    await runRelease(harness.optionsFor(v2Sha, 'rehearse'));
    const rehearsedReceipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
    );
    if (rehearsedReceipt.gateEvidence.mode !== 'executed') {
      throw new Error('expected executed receipt gate evidence');
    }
    expect(rehearsedReceipt.gateEvidence.databaseGates).toEqual([]);

    /* A subsequent deploy that fails db-gate must report databaseGates: [], not stale ['db-gate']. */
    const flagPath = path.join(harness.fixture.runtimeRoot, dbGateFlagFile);
    await Bun.write(flagPath, 'fail');
    const deployOptions = (digest: string) =>
      ReleaseOptionsSchema.parse({
        ...harness.optionsFor(v2Sha, 'deploy'),
        candidateDigest: digest,
      });
    await expect(
      runRelease(deployOptions(rehearsedReceipt.candidateDigest)),
    ).rejects.toThrow();
    const failedDeployAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    if (failedDeployAttempt.gateEvidence?.mode !== 'executed') {
      throw new Error('expected executed attempt gate evidence');
    }
    expect(failedDeployAttempt.gateEvidence.databaseGates).toEqual([]);

    /* Clearing the db-gate failure allows deploy to run db-gate and succeed. */
    await rm(flagPath, { force: true });
    await runRelease(deployOptions(rehearsedReceipt.candidateDigest));
    expect(await getActiveReleaseSha(layout)).toBe(v2Sha);
    const succeededDeployAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    if (succeededDeployAttempt.gateEvidence?.mode !== 'executed') {
      throw new Error('expected executed attempt gate evidence after deploy');
    }
    expect(succeededDeployAttempt.gateEvidence.databaseGates).toEqual(['db-gate']);
  }, 120_000);
});
