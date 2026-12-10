import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import {
  RehearsalReceiptSchema,
  type ReleaseMetadata,
  type ReleaseVerification,
  ReleaseVerificationSchema,
} from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readPreviousVerification } from '../src/engine/previous-verification.ts';
import { runRelease } from '../src/engine/release.ts';
import { assertServingComposition } from '../src/engine/serving-composition-admission.ts';
import { readServingComposition } from '../src/plan/serving-composition.ts';
import {
  ServingCompositionRefusal,
  type ServingCompositionRefusalCode,
} from '../src/plan/serving-composition-refusal.ts';
import { ProcessActivationIntentSchema } from '../src/process/process-activation.ts';
import { createActivationSetIdentity } from '../src/process/process-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createProcessScopedFixture } from './fixtures/process-scoped-reuse.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function confirmedServingRelease() {
  const fixture = await createProcessScopedFixture({ names: ['backend', 'web'] });
  const confirmations: boolean[] = [];
  const supervisor = fixture.project.processSupervisor;
  const project = boundReleaseProject({
    ...fixture.project,
    verificationReportFile: 'runtime/custom-verification.json',
    processSupervisor: {
      ...supervisor,
      plan: async (context, input) => {
        confirmations.push(input.previouslyVerified);
        return supervisor.plan(context, input);
      },
    },
  });
  await runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project }));
  const predecessor = await readServingComposition(fixture.base.runtimeRoot);
  if (!predecessor) throw new Error('fixture predecessor is missing');
  await Bun.write(
    path.join(fixture.base.publisherRoot, 'packages/web/change.ts'),
    'export const version = 2;\n',
  );
  await git(fixture.base.publisherRoot, 'add', 'packages/web/change.ts');
  await git(fixture.base.publisherRoot, 'commit', '-m', 'fixture web release');
  await git(fixture.base.publisherRoot, 'push', 'origin', 'main');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    command: 'auto',
    sha: await git(fixture.base.publisherRoot, 'rev-parse', 'HEAD'),
    plan: { ...fixture.plan(['web']), servingComposition: predecessor },
  });
  await runRelease(options);
  const layout = createReleaseLayout(options);
  const reportPath = path.join(layout.stateRoot, project.verificationReportFile);
  return { fixture, options, layout, reportPath, confirmations };
}

/** Refusal must leave every file, link, directory and mode in the owned trees intact. */
async function treeEvidence(root: string): Promise<Record<string, string>> {
  const rootStat = await lstat(root).catch((error: unknown) => {
    if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return null;
    throw error;
  });
  if (!rootStat) return {};
  const entries = await readdir(root, { withFileTypes: true });
  const result: Record<string, string> = { '.': `directory:${rootStat.mode}` };
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    const mode = (await lstat(file)).mode;
    if (entry.isSymbolicLink())
      result[entry.name] = `${mode}:link:${await readlink(file)}`;
    else if (entry.isDirectory()) {
      result[`${entry.name}/`] = `directory:${mode}`;
      for (const [relative, digest] of Object.entries(await treeEvidence(file)))
        result[`${entry.name}/${relative}`] = digest;
    } else
      result[entry.name] = `${mode}:${createHash('sha256')
        .update(await readFile(file))
        .digest('hex')}`;
  }
  return result;
}

test('ordinary verify proves a selective serving SHA for prewarm, fresh rehearse and deploy', async () => {
  const { fixture, options, layout, reportPath, confirmations } =
    await confirmedServingRelease();
  const metadata = await readReleaseMetadata(layout);
  const report = ReleaseVerificationSchema.parse(await Bun.file(reportPath).json());
  expect(
    Reflect.has(await Bun.file(layout.metadataPath).json(), 'verifiedAt'),
  ).toBeFalse();
  expect(report.processBindings.backend?.sha).toBe(fixture.options.sha);
  expect(report.processBindings.web?.sha).toBe(options.sha);
  expect(report.processActivation).toEqual(metadata.processActivation);
  expect(await readServingComposition(fixture.base.runtimeRoot)).not.toEqual(
    options.plan?.servingComposition,
  );
  const serving = fixture.snapshot();
  await runRelease(ReleaseOptionsSchema.parse({ ...options, command: 'prewarm' }));
  expect(fixture.snapshot()).toEqual(serving);
  await runRelease(ReleaseOptionsSchema.parse({ ...options, command: 'rehearse' }));
  expect(fixture.snapshot()).toEqual(serving);
  const receipt = RehearsalReceiptSchema.parse(
    await Bun.file(layout.rehearsalReceiptPath).json(),
  );
  expect(receipt.expectedCurrentSha).toBe(options.sha);
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...options,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    }),
  );
  expect(confirmations).toEqual([false, false, true]);
  const attempt = ReleaseAttemptSchema.parse(
    await Bun.file(layout.attemptReportPath).json(),
  );
  expect(attempt.status).toBe('verified');
  const repeated = ReleaseVerificationSchema.parse(await Bun.file(reportPath).json());
  expect(repeated.sha).toBe(options.sha);
  expect(repeated.processActivation).toEqual(
    (await readReleaseMetadata(layout)).processActivation,
  );
  expect(repeated.processBindings.backend).toEqual(report.processBindings.backend);
}, 60_000);

test('unconfirmed and changed serving evidence refuses before any release mutation', async () => {
  const { fixture, options, layout, reportPath, confirmations } =
    await confirmedServingRelease();
  const originalMetadata = await readReleaseMetadata(layout);
  const originalReport = ReleaseVerificationSchema.parse(
    await Bun.file(reportPath).json(),
  );
  const originalMarkerBytes = await readFile(layout.metadataPath);
  const originalReportBytes = await readFile(reportPath);
  const plan = options.plan;
  if (!plan) throw new Error('fixture plan is missing');
  type Control = {
    name: string;
    code: ServingCompositionRefusalCode;
    edit?: (metadata: ReleaseMetadata, report: ReleaseVerification) => void;
    report?: 'missing' | 'json' | 'shape';
    marker?: 'json' | 'shape';
    otherSha?: boolean;
    sameComposition?: boolean;
  };
  const controls: Control[] = [
    {
      name: 'malformed marker JSON',
      marker: 'json',
      code: 'serving-composition-invalid',
    },
    {
      name: 'malformed marker contract',
      marker: 'shape',
      code: 'serving-composition-invalid',
    },
    {
      name: 'activated marker without verification',
      report: 'missing',
      code: 'serving-verification-missing',
    },
    {
      name: 'malformed report JSON',
      report: 'json',
      code: 'serving-verification-invalid',
    },
    {
      name: 'malformed report contract',
      report: 'shape',
      code: 'serving-verification-invalid',
    },
    {
      name: 'another verified SHA',
      code: 'serving-verification-mismatch',
      edit: (_m, r) => {
        r.sha = 'f'.repeat(40);
      },
    },
    {
      name: 'different sealed plan',
      code: 'candidate-composition-mismatch',
      edit: (m) => {
        m.preparedPlanDigest = 'f'.repeat(64);
      },
    },
    {
      name: 'different sealed plan even with equal composition',
      sameComposition: true,
      code: 'candidate-composition-mismatch',
      edit: (m) => {
        m.preparedPlanDigest = 'f'.repeat(64);
      },
    },
    {
      name: 'different activation plan',
      code: 'serving-verification-mismatch',
      edit: (m) => {
        if (m.processActivation) m.processActivation.planDigest = 'f'.repeat(64);
      },
    },
    {
      name: 'incomplete activation',
      code: 'serving-verification-mismatch',
      edit: (m, r) => {
        if (m.processActivation?.progress)
          m.processActivation.progress.activationCompleted = false;
        r.processActivation = structuredClone(m.processActivation);
      },
    },
    {
      name: 'changed verified process bindings',
      code: 'serving-verification-mismatch',
      edit: (_m, r) => {
        if (r.processBindings.web)
          r.processBindings.web.outputs['out/web'] = 'f'.repeat(64);
      },
    },
    {
      name: 'inconsistent activation-set bindings',
      code: 'serving-verification-invalid',
      edit: (m) => {
        if (m.processActivation?.bindings.web)
          m.processActivation.bindings.web.outputs['out/web'] = 'f'.repeat(64);
      },
    },
    {
      name: 'changed valid activated process bindings',
      code: 'serving-verification-mismatch',
      edit: (m) => {
        const activation = m.processActivation;
        if (!activation?.bindings.web)
          throw new Error('fixture web activation is missing');
        activation.bindings.web.outputs['out/web'] = 'f'.repeat(64);
        activation.activationSet = createActivationSetIdentity({
          logicalReleaseSha: m.sha,
          bindings: activation.bindings,
        });
      },
    },
    {
      name: 'verification before activation',
      code: 'serving-verification-mismatch',
      edit: (m, r) => {
        r.verifiedAt = new Date(
          Date.parse(m.activatedAt ?? r.verifiedAt) - 1,
        ).toISOString();
      },
    },
    {
      name: 'stale verification for a new activation with the same SHA and plan',
      code: 'serving-verification-mismatch',
      edit: (m, r) => {
        m.activatedAt = new Date(Date.parse(r.verifiedAt) + 1).toISOString();
        if (m.processActivation) m.processActivation.activatedAt = m.activatedAt;
      },
    },
    {
      name: 'another activation event with identical SHA, plan, bindings and timestamps',
      code: 'serving-verification-mismatch',
      edit: (m) => {
        const after = m.processActivation?.after.web;
        if (!after) throw new Error('fixture web snapshot is missing');
        after.pid += 1;
      },
    },
    {
      name: 'invalid process name in serving projection',
      code: 'serving-composition-invalid',
      edit: (m) => {
        const activation = m.processActivation;
        if (!activation?.bindings.web) throw new Error('fixture web binding is missing');
        activation.bindings.INVALID_NAME = activation.bindings.web;
      },
    },
    {
      name: 'unfinished activation intent',
      code: 'serving-composition-unsettled',
      edit: (m) => {
        const activation = m.processActivation;
        if (!activation) throw new Error('fixture activation is missing');
        m.processActivationIntent = ProcessActivationIntentSchema.parse({
          schemaVersion: 1,
          planDigest: activation.planDigest,
          targetBindingStrategy: activation.targetBindingStrategy,
          selectedProcesses: activation.selectedProcesses,
          actions: activation.actions,
          intendedBindings: activation.bindings,
          previousBindings: activation.predecessorBindings ?? {},
          before: activation.before,
          createdAt: activation.activatedAt,
        });
      },
    },
    {
      name: 'wrong report plan',
      code: 'serving-verification-mismatch',
      edit: (_m, r) => {
        r.plan = { ...plan, reason: 'other intent' };
      },
    },
    {
      name: 'ordinary foreign candidate with changed composition',
      otherSha: true,
      code: 'serving-composition-changed',
    },
  ];
  for (const control of controls) {
    const metadata = structuredClone(originalMetadata);
    const report = structuredClone(originalReport);
    control.edit?.(metadata, report);
    await Bun.write(
      layout.metadataPath,
      control.marker === 'json'
        ? '{'
        : control.marker === 'shape'
          ? '{}'
          : JSON.stringify(metadata),
    );
    await Bun.write(
      reportPath,
      control.report === 'json'
        ? '{'
        : control.report === 'shape'
          ? '{}'
          : JSON.stringify(report),
    );
    if (control.report === 'missing') await rm(reportPath);
    const repeat = ReleaseOptionsSchema.parse({
      ...options,
      command: 'prewarm',
      ...(control.otherSha ? { sha: fixture.options.sha } : {}),
      ...(control.sameComposition
        ? {
            plan: {
              ...plan,
              servingComposition: await readServingComposition(fixture.base.runtimeRoot),
            },
          }
        : {}),
    });
    const before = {
      runtime: await treeEvidence(fixture.base.runtimeRoot),
      node: await treeEvidence(path.join(fixture.base.root, 'node-state')),
      source: await treeEvidence(fixture.base.repositoryRoot),
      token: canonicalDigest(await readFile(fixture.base.environmentFile, 'utf8')),
      processes: fixture.snapshot(),
      confirmations: [...confirmations],
    };
    const failure = await runRelease(repeat).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure, control.name).toBeInstanceOf(ServingCompositionRefusal);
    expect(
      failure instanceof ServingCompositionRefusal ? failure.code : null,
      control.name,
    ).toBe(control.code);
    expect(
      {
        runtime: await treeEvidence(fixture.base.runtimeRoot),
        node: await treeEvidence(path.join(fixture.base.root, 'node-state')),
        source: await treeEvidence(fixture.base.repositoryRoot),
        token: canonicalDigest(await readFile(fixture.base.environmentFile, 'utf8')),
        processes: fixture.snapshot(),
        confirmations: [...confirmations],
      },
      control.name,
    ).toEqual(before);
  }
  await Bun.write(layout.metadataPath, originalMarkerBytes);
  await rm(reportPath, { force: true });
  const current = await readServingComposition(fixture.base.runtimeRoot);
  if (!current) throw new Error('fixture current is missing');
  // Matching ordinary composition admits a plan; it is not proof of verification.
  await assertServingComposition({
    runtimeRoot: fixture.base.runtimeRoot,
    expected: current,
  });
  expect(
    (
      await readPreviousVerification({
        metadata: originalMetadata,
        sha: options.sha,
        planDigest: canonicalDigest(plan),
        verificationReportPath: reportPath,
      })
    ).verified,
  ).toBeFalse();
  await Bun.write(reportPath, originalReportBytes);
  // Historical writers had no progress record and no persisted component plan.
  const historical = structuredClone(originalMetadata);
  const historicalReport = structuredClone(originalReport);
  if (!historical.processActivation) throw new Error('fixture activation is missing');
  historical.processActivation.schemaVersion = 1;
  historical.processActivation.activationSet = null;
  delete historical.processActivation.progress;
  historicalReport.processActivation = structuredClone(historical.processActivation);
  historicalReport.plan = null;
  await Bun.write(layout.metadataPath, JSON.stringify(historical));
  await Bun.write(reportPath, JSON.stringify(historicalReport));
  await assertServingComposition({
    runtimeRoot: fixture.base.runtimeRoot,
    expected: plan.servingComposition ?? current,
    completed: {
      sha: options.sha,
      planDigest: canonicalDigest(plan),
      verificationReportFile: options.project.verificationReportFile,
    },
  });
  expect(
    (
      await readPreviousVerification({
        metadata: historical,
        sha: options.sha,
        planDigest: canonicalDigest(plan),
        verificationReportPath: reportPath,
      })
    ).verified,
  ).toBeTrue();
}, 60_000);

test('filesystem activation with no process bindings also repeats from its real verification report', async () => {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  await runRelease(fixture.options);
  const predecessor = await readServingComposition(fixture.runtimeRoot);
  await Bun.write(
    path.join(fixture.publisherRoot, 'next.ts'),
    'export const next = true;\n',
  );
  await git(fixture.publisherRoot, 'add', 'next.ts');
  await git(fixture.publisherRoot, 'commit', '-m', 'fixture next filesystem release');
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'auto',
    sha: await git(fixture.publisherRoot, 'rev-parse', 'HEAD'),
    plan: { ...fixture.options.plan, servingComposition: predecessor },
  });
  await runRelease(options);
  const layout = createReleaseLayout(options);
  expect((await readReleaseMetadata(layout)).processActivation?.bindings).toEqual({});
  await runRelease(ReleaseOptionsSchema.parse({ ...options, command: 'prewarm' }));
  await runRelease(ReleaseOptionsSchema.parse({ ...options, command: 'rehearse' }));
  const receipt = RehearsalReceiptSchema.parse(
    await Bun.file(layout.rehearsalReceiptPath).json(),
  );
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...options,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    }),
  );
  expect(
    ReleaseAttemptSchema.parse(await Bun.file(layout.attemptReportPath).json()).status,
  ).toBe('verified');
}, 60_000);
