import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { link, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, canonicalJson } from 'stitchdevkit';
import { resolvePm2StopPolicies } from '../src/adapters/pm2-stop-policy.ts';
import { retireVerifiedPm2StopPolicyAdoptions } from '../src/adapters/pm2-stop-policy-retirement.ts';
import { Pm2StopPolicyRetirementSchema } from '../src/adapters/pm2-stop-policy-retirement-contract.ts';
import {
  pm2StopPolicyRetirementFile,
  readPm2StopPolicyRetirement,
} from '../src/adapters/pm2-stop-policy-retirement-store.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { ProcessActivationEvidenceSchema } from '../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import {
  pm2StopPolicyRetirementFixture,
  RETIREMENT_PROCESS,
  retirementMetadata,
} from './fixtures/pm2-stop-policy-retirement-state.ts';

let reportConsole: { mockRestore(): void } | undefined;
beforeEach(() => {
  reportConsole = spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => reportConsole?.mockRestore());

function resolve(context: ReleaseProcessContext, snapshot: ReleaseProcessSnapshot) {
  return resolvePm2StopPolicies({
    context,
    names: [RETIREMENT_PROCESS],
    snapshots: { [RETIREMENT_PROCESS]: snapshot },
  });
}

for (const control of ['stopped', 'zero-pid', 'unproven-definition'])
  test(`a ${control} predecessor cannot supply a live stop policy`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    expect(
      (await resolve(f.fixedContext, f.old.snapshot))[RETIREMENT_PROCESS],
    ).toMatchObject({
      source: 'predecessor-adoption',
      generationDigest: f.old.snapshot.runtimeGeneration?.digest,
    });
    await expect(
      resolve(f.fixedContext, {
        ...f.old.snapshot,
        ...(control === 'stopped' ? { pid: 0, status: 'stopped' } : {}),
        ...(control === 'zero-pid' ? { pid: 0 } : {}),
        ...(control === 'unproven-definition' ? { definitionCanonical: false } : {}),
      }),
    ).rejects.toThrow('pm2-stop-policy-generation-unproven');
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
  });

test('Old → Fixed → Next retains the declaration, retires once, and preserves immutable metadata', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  const oldMetadata = await readFile(
    path.join(f.oldContext.releaseRoot, '.release.json'),
    'utf8',
  );
  const policy = await resolve(f.fixedContext, f.old.snapshot);
  expect(policy[RETIREMENT_PROCESS]?.source).toBe('predecessor-adoption');
  await expect(resolve(f.nextContext, f.fixed.snapshot)).rejects.toThrow(
    'pm2-stop-policy-adoption-mismatch',
  );
  const before = canonicalJson(f.options.project.processActivation);
  const report = await verifyRelease(f.options, {});
  const receipt = await readPm2StopPolicyRetirement(f.fixedContext, f.adoption);
  expect(receipt?.verification.reportDigest).toBe(canonicalDigest(report));
  expect(receipt?.predecessor.stop).toMatchObject({
    status: 'clean',
    exitCode: 130,
    removed: true,
  });
  expect(canonicalJson(f.options.project.processActivation)).toBe(before);
  expect(
    (await resolve(f.nextContext, f.fixed.snapshot))[RETIREMENT_PROCESS]?.source,
  ).toBe('generation');
  expect(
    (await resolve(f.nextContext, f.next.snapshot))[RETIREMENT_PROCESS]?.generationDigest,
  ).toBe(f.next.binding.runtimeGeneration?.digest);
  await expect(resolve(f.nextContext, f.old.snapshot)).rejects.toThrow(
    'pm2-stop-policy-adoption-retired-predecessor',
  );
  await retireVerifiedPm2StopPolicyAdoptions({ options: f.options, report });
  expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toEqual(receipt);
  expect(
    await readFile(path.join(f.oldContext.releaseRoot, '.release.json'), 'utf8'),
  ).toBe(oldMetadata);
  await rm(f.oldContext.releaseRoot, { recursive: true });
  expect(
    (await resolve(f.nextContext, f.fixed.snapshot))[RETIREMENT_PROCESS]?.source,
  ).toBe('generation');
  const file = path.join(
    f.fixedContext.stateRoot,
    pm2StopPolicyRetirementFile(f.fixedContext, f.adoption),
  );
  expect((await stat(file)).nlink).toBe(1);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

for (const phase of ['protected', 'public'])
  test(`${phase} verification failure does not retire the adoption`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    const project = defineReleaseProject({
      ...f.options.project,
      probes: [
        {
          id: phase,
          phase: phase === 'public' ? 'public' : 'post-activation',
          verify: async () => {
            throw new Error(`${phase}-control`);
          },
        },
      ],
    });
    await expect(verifyRelease({ ...f.options, project }, {})).rejects.toThrow(
      `${phase}-control`,
    );
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
    await expect(resolve(f.nextContext, f.fixed.snapshot)).rejects.toThrow(
      'pm2-stop-policy-adoption-mismatch',
    );
  });

test('rollback verification never retires a clean adoption', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  await verifyRelease({ ...f.options, command: 'rollback' }, {});
  expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
});

test('mutable deployment settings preserve the retired owning identity and exact adoption', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  await verifyRelease(f.options, {});
  const project = defineReleaseProject({
    ...f.options.project,
    deployment: {
      deploymentId: 'retirement',
      environment: 'test',
      profile: 'preview',
      ttlMs: 60_000,
      buildMode: 'build-in-place',
      run: {
        primaryCommandId: 'worker',
        commands: [
          {
            id: 'worker',
            executable: 'node',
            args: ['worker.js'],
            readiness: { kind: 'none' },
          },
        ],
      },
    },
  });
  const context = { ...f.nextContext, project };
  expect(pm2StopPolicyRetirementFile(context, f.adoption)).toBe(
    pm2StopPolicyRetirementFile(f.fixedContext, f.adoption),
  );
  expect((await resolve(context, f.fixed.snapshot))[RETIREMENT_PROCESS]?.source).toBe(
    'generation',
  );
  await expect(resolve(context, f.old.snapshot)).rejects.toThrow(
    'pm2-stop-policy-adoption-retired-predecessor',
  );
});

for (const control of [
  'missing-progress',
  'incomplete',
  'unknown',
  'already-stopped',
  'generation-policy',
  'wrong-pid',
  'unclean-exit',
  'not-removed',
])
  test(`retirement requires complete exact clean stop evidence: ${control}`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    const activation = ProcessActivationEvidenceSchema.parse({
      ...f.activation,
      ...(control === 'missing-progress' ? { progress: undefined } : {}),
      ...(control === 'incomplete'
        ? { progress: { ...f.activation.progress, activationCompleted: false } }
        : {}),
      ...(control === 'unknown' ? { observation: 'unknown' } : {}),
      operations: f.activation.operations.map((operation) => ({
        ...operation,
        stops: operation.stops?.map((stop) => ({
          ...stop,
          ...(control === 'already-stopped' ? { status: 'already-stopped' } : {}),
          ...(control === 'generation-policy'
            ? { policy: { ...stop.policy, source: 'generation' } }
            : {}),
          ...(control === 'wrong-pid' ? { pid: 999 } : {}),
          ...(control === 'unclean-exit' ? { exitCode: 7, journalExitCode: 7 } : {}),
          ...(control === 'not-removed' ? { removed: false } : {}),
        })),
      })),
    });
    await retirementMetadata(f.fixedContext, activation);
    if (control === 'incomplete')
      await expect(verifyRelease(f.options, {})).rejects.toThrow(
        'Process activation is unfinished',
      );
    else if (['wrong-pid', 'unclean-exit', 'not-removed'].includes(control))
      await expect(verifyRelease(f.options, {})).rejects.toThrow(
        'Retirement requires the exact observed clean adoption stop',
      );
    else await verifyRelease(f.options, {});
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
  });

for (const control of [
  'sha',
  'digest',
  'policy',
  'deployment',
  'environment',
  'project',
  'current-link',
  'runtime-root',
  'state-root',
])
  test(`a retired declaration has no authority in another exact scope: ${control}`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    await verifyRelease(f.options, {});
    const changed = defineReleaseProject({
      ...f.options.project,
      ...(control === 'project' ? { id: 'different-project' } : {}),
      ...(control === 'deployment'
        ? { deployment: { deploymentId: 'another', environment: 'test' } }
        : {}),
      ...(control === 'environment'
        ? { deployment: { deploymentId: 'retirement', environment: 'another' } }
        : {}),
      ...(control === 'runtime-root'
        ? { runtimeRoot: path.join(f.root, 'foreign-runtime') }
        : {}),
      processActivation: {
        ...f.options.project.processActivation,
        predecessorStopPolicyAdoptions: [
          {
            ...f.adoption,
            ...(control === 'sha' ? { sha: 'f'.repeat(40) } : {}),
            ...(control === 'digest' ? { generationDigest: 'f'.repeat(64) } : {}),
            ...(control === 'policy'
              ? { policy: { kind: 'signal-exit-code', codes: [130] } }
              : {}),
          },
        ],
      },
    });
    const context = {
      ...f.nextContext,
      project: changed,
      ...(control === 'current-link'
        ? { currentLink: path.join(f.runtimeRoot, 'foreign-current') }
        : {}),
      ...(control === 'state-root' ? { stateRoot: f.root } : {}),
    };
    await expect(resolve(context, f.fixed.snapshot)).rejects.toThrow(
      'pm2-stop-policy-adoption-mismatch',
    );
  });

for (const control of [
  'checksum',
  'scope-checksum',
  'self-consistency',
  'report-checksum',
  'report-evidence',
  'corrupt-json',
  'foreign',
  'hardlink',
  'symlink',
  'missing',
])
  test(`retirement receipt is read as exact stable owner state: ${control}`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    await verifyRelease(f.options, {});
    const file = path.join(
      f.fixedContext.stateRoot,
      pm2StopPolicyRetirementFile(f.fixedContext, f.adoption),
    );
    const receipt = Pm2StopPolicyRetirementSchema.parse(
      JSON.parse(await readFile(file, 'utf8')),
    );
    if (control === 'missing') await rm(file);
    else if (control === 'corrupt-json') await writeFile(file, '{incomplete');
    else if (control === 'hardlink') await link(file, `${file}.link`);
    else if (control === 'symlink') {
      await rm(file);
      await symlink(path.join(f.fixedContext.releaseRoot, '.release.json'), file);
    } else {
      const mutated = {
        ...receipt,
        ...(control === 'checksum' ? { digest: 'f'.repeat(64) } : {}),
        ...(control === 'scope-checksum' ? { scopeDigest: 'f'.repeat(64) } : {}),
        ...(control === 'self-consistency'
          ? {
              predecessor: {
                ...receipt.predecessor,
                stop: { ...receipt.predecessor.stop, pid: 999 },
              },
            }
          : {}),
        ...(control === 'report-checksum'
          ? { verification: { ...receipt.verification, reportDigest: 'f'.repeat(64) } }
          : {}),
        ...(control === 'report-evidence'
          ? {
              verification: {
                ...receipt.verification,
                report: {
                  ...receipt.verification.report,
                  processActivation: {
                    ...f.activation,
                    progress: {
                      ...f.activation.progress,
                      predecessorStop: 'attempted',
                      candidateStart: 'observed',
                      currentSwitch: 'completed',
                      activationCompleted: false,
                    },
                  },
                },
              },
            }
          : {}),
        ...(control === 'foreign'
          ? {
              scope: {
                ...receipt.scope,
                projectId: 'foreign',
                deploymentIdentity: {
                  ...receipt.scope.deploymentIdentity,
                  schemaVersion: 1,
                  projectId: 'foreign',
                  deploymentId: 'retirement',
                  environment: 'test',
                },
              },
            }
          : {}),
      };
      const { digest: _digest, ...content } = mutated;
      if (control !== 'checksum') mutated.digest = canonicalDigest(content);
      if (control === 'report-evidence') {
        mutated.verification.reportDigest = canonicalDigest(mutated.verification.report);
        const { digest: _evidenceDigest, ...evidenceContent } = mutated;
        mutated.digest = canonicalDigest(evidenceContent);
      }
      if (control === 'foreign') {
        mutated.scopeDigest = canonicalDigest(mutated.scope);
        const { digest: _foreignDigest, ...foreignContent } = mutated;
        mutated.digest = canonicalDigest(foreignContent);
      }
      await writeFile(file, JSON.stringify(mutated));
    }
    await expect(resolve(f.nextContext, f.fixed.snapshot)).rejects.toThrow(
      control === 'missing'
        ? 'pm2-stop-policy-adoption-mismatch'
        : 'pm2-stop-policy-retirement-unproven',
    );
  });

test('retirement still authenticates the live successor bytes and its own policy', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  await verifyRelease(f.options, {});
  await writeFile(
    path.join(f.fixedContext.releaseRoot, 'worker.js'),
    'changed immutable bytes',
  );
  await expect(resolve(f.nextContext, f.fixed.snapshot)).rejects.toThrow(
    'pm2-stop-policy-bytes-unproven',
  );
  const layout = createReleaseLayout(f.options);
  expect(
    await readFile(
      path.join(layout.stateRoot, f.options.project.verificationReportFile),
      'utf8',
    ),
  ).toContain(f.options.sha);
});

for (const control of ['sha', 'digest', 'policy', 'missing-policy'])
  test(`retirement never supplies or authenticates a modified live generation: ${control}`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    await verifyRelease(f.options, {});
    const generation = f.fixed.snapshot.runtimeGeneration;
    if (!generation) throw new Error('Fixture current generation missing');
    const changed: ReleaseProcessSnapshot = {
      ...f.fixed.snapshot,
      runtimeGeneration: {
        ...generation,
        ...(control === 'sha' ? { sha: 'f'.repeat(40) } : {}),
        ...(control === 'digest' ? { digest: 'f'.repeat(64) } : {}),
        process: {
          ...generation.process,
          ...(control === 'policy'
            ? { stopExitPolicy: { kind: 'signal-exit-code', codes: [130] } }
            : {}),
          ...(control === 'missing-policy' ? { stopExitPolicy: undefined } : {}),
        },
      },
    };
    const cause =
      control === 'missing-policy'
        ? 'pm2-stop-policy-adoption-mismatch'
        : control === 'sha'
          ? 'pm2-stop-policy-generation-unproven'
          : 'pm2-stop-policy-bytes-unproven';
    await expect(resolve(f.nextContext, changed)).rejects.toThrow(cause);
  });

for (const control of ['instance', 'current'])
  test(`retirement fences the serving instance and current after the durable verified report: ${control}`, async () => {
    const f = await pm2StopPolicyRetirementFixture();
    const project = defineReleaseProject({
      ...f.options.project,
      processSupervisor: {
        ...f.options.project.processSupervisor,
        async inspect() {
          if (control === 'current') {
            await rm(f.fixedContext.currentLink);
            await symlink(f.oldContext.releaseRoot, f.fixedContext.currentLink);
          }
          return {
            [RETIREMENT_PROCESS]:
              control === 'instance'
                ? { ...f.fixed.snapshot, pid: 999 }
                : f.fixed.snapshot,
          };
        },
      },
    });
    await expect(verifyRelease({ ...f.options, project }, {})).rejects.toThrow(
      'pm2-stop-policy-retirement-serving-unproven',
    );
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
    const reportFile = path.join(
      f.fixedContext.stateRoot,
      project.verificationReportFile,
    );
    expect(await readFile(reportFile, 'utf8')).toContain(f.fixedContext.sha);
  });

test('a recovery verification of the activated release retires the adoption', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  const report = await verifyRelease(f.options, {}, { logWindow: 'verification' });
  const receipt = await readPm2StopPolicyRetirement(f.fixedContext, f.adoption);
  expect(receipt?.verification.reportDigest).toBe(canonicalDigest(report));
  expect(
    (await resolve(f.nextContext, f.fixed.snapshot))[RETIREMENT_PROCESS]?.source,
  ).toBe('generation');
});

test('a recovery verification after the successor restarted keeps the adoption declared', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  const project = defineReleaseProject({
    ...f.options.project,
    processSupervisor: {
      ...f.options.project.processSupervisor,
      async inspect() {
        return { [RETIREMENT_PROCESS]: { ...f.fixed.snapshot, pid: 999 } };
      },
    },
  });
  await verifyRelease({ ...f.options, project }, {}, { logWindow: 'verification' });
  expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
});

test('partial database verification cannot retire a stop-policy adoption', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  await verifyRelease(f.options, {}, { databaseMode: 'not-checked' });
  expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
});
