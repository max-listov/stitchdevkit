import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineReleaseProject } from '../src/contract/project.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { runProbePhase } from '../src/engine/stages/preflight.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('content and external candidate identity', () => {
  test('applies authorized content before a DB-reading build and seals its fingerprint', async () => {
    const fixture = await createReleaseFixture();
    const contentPath = path.join(fixture.runtimeRoot, 'state', 'data', 'catalog');
    await mkdir(path.dirname(contentPath), { recursive: true });
    await writeFile(contentPath, 'old');
    let backups = 0;
    let applies = 0;
    let probeCalls = 0;
    const project = defineReleaseProject({
      ...fixture.project,
      buildCaches: [],
      buildInputs: [
        {
          id: 'catalog-state',
          components: ['fixture'],
          async fingerprint() {
            return fingerprint(await readFile(contentPath, 'utf8'));
          },
        },
      ],
      content: {
        id: 'catalog',
        components: ['fixture'],
        buildInputProviderIds: ['catalog-state'],
        overwriteScopes: ['protected-records'],
        async inspect() {
          const current = await readFile(contentPath, 'utf8');
          return {
            desiredFingerprint: fingerprint('new'),
            currentFingerprint: fingerprint(current),
            changes: current === 'new' ? [] : ['catalog:update'],
            requiredOverwriteScopes: current === 'new' ? [] : ['protected-records'],
          };
        },
        async backup() {
          backups += 1;
          return {
            id: 'backup-1',
            digest: fingerprint(await readFile(contentPath, 'utf8')),
          };
        },
        async apply(_context, input) {
          applies += 1;
          expect(input.overwriteScopes).toEqual(['protected-records']);
          await writeFile(contentPath, 'new');
        },
      },
      componentCommands: {
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: {
          'fixture-build': {
            executable: 'bun',
            args: [
              '-e',
              `await Bun.write('build-output', await Bun.file(${JSON.stringify(contentPath)}).text())`,
            ],
          },
        },
      },
      probes: [
        {
          id: 'transient-readiness',
          phase: 'pre-activation',
          retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 1_000 },
          async verify() {
            probeCalls += 1;
            if (probeCalls === 1) {
              throw new ReleaseProbeFailure('transient-transport', 'credential-marker');
            }
          },
        },
      ],
    });
    const plan = ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      probes: ['transient-readiness'],
      buildInputProviderIds: ['catalog-state'],
      buildInputFingerprints: { 'catalog-state': fingerprint('new') },
      contentActions: ['catalog'],
      contentOverwriteScopes: ['protected-records'],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      plan,
      processMode: 'filesystem',
    });
    await runRelease(options);
    const layout = createReleaseLayout(options);
    expect(await readFile(path.join(layout.releaseRoot, 'build-output'), 'utf8')).toBe(
      'new',
    );
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect({ backups, applies, probeCalls }).toEqual({
      backups: 1,
      applies: 1,
      probeCalls: 2,
    });
    const receipt = ReleaseLifecycleReceiptSchema.parse(
      JSON.parse(await readFile(layout.lifecycleReceiptPath, 'utf8')),
    );
    expect(receipt.content).toMatchObject({
      capabilityId: 'catalog',
      mutationApplied: true,
      overwriteScopes: ['protected-records'],
    });
    expect(receipt.buildInputFingerprints).toEqual({
      'catalog-state': fingerprint('new'),
    });
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.stages.map((stage) => stage.id)).toContain('content');
    const evidence = JSON.stringify(
      JSON.parse(
        await readFile(
          path.join(fixture.runtimeRoot, 'state/runtime/verification.json'),
          'utf8',
        ),
      ),
    );
    expect(evidence).toContain('transient transport failure');
    expect(evidence).not.toContain('credential-marker');
    await writeFile(contentPath, 'drifted-after-activation');
    await expect(runRelease(options)).rejects.toThrow(
      'External build inputs changed for an active or process-bound release',
    );
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
  });

  test('refuses protected content before backup when exact scope is absent', async () => {
    const fixture = await createReleaseFixture();
    let backupCalled = false;
    const project = defineReleaseProject({
      ...fixture.project,
      content: {
        id: 'catalog',
        components: ['fixture'],
        buildInputProviderIds: [],
        overwriteScopes: ['protected-records'],
        async inspect() {
          return {
            desiredFingerprint: fingerprint('new'),
            currentFingerprint: fingerprint('old'),
            changes: ['catalog:update'],
            requiredOverwriteScopes: ['protected-records'],
          };
        },
        async backup() {
          backupCalled = true;
          return { id: 'nope', digest: fingerprint('old') };
        },
        async apply() {},
      },
    });
    const plan = ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      contentActions: ['catalog'],
      contentOverwriteScopes: [],
    });
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'auto',
          project,
          plan,
          processMode: 'filesystem',
        }),
      ),
    ).rejects.toThrow('requires explicit --content-overwrite protected-records');
    expect(backupCalled).toBeFalse();
  });

  test('never retries an uncertain content apply and records manual recovery', async () => {
    const fixture = await createReleaseFixture();
    let applies = 0;
    const project = defineReleaseProject({
      ...fixture.project,
      content: {
        id: 'catalog',
        components: ['fixture'],
        buildInputProviderIds: [],
        overwriteScopes: [],
        async inspect() {
          return {
            desiredFingerprint: fingerprint('new'),
            currentFingerprint: fingerprint('old'),
            changes: ['catalog:update'],
            requiredOverwriteScopes: [],
          };
        },
        async backup() {
          return { id: 'backup-before-apply', digest: fingerprint('old') };
        },
        async apply() {
          applies += 1;
          throw new Error('fixture apply outcome unknown');
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        contentActions: ['catalog'],
        contentOverwriteScopes: [],
      }),
      processMode: 'filesystem',
    });
    await expect(runRelease(options)).rejects.toThrow('fixture apply outcome unknown');
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
    );
    expect(attempt.recovery).toBe('manual-required');
    expect(attempt.contentProgress).toMatchObject({
      status: 'applying',
      capabilityId: 'catalog',
      backup: { id: 'backup-before-apply', digest: fingerprint('old') },
    });
    await expect(runRelease(options)).rejects.toThrow('unknown apply outcome');
    expect(applies).toBe(1);
  });

  test('invalidates and rebuilds only an unbound stale candidate', async () => {
    const fixture = await createReleaseFixture();
    let external = 'one';
    const project = defineReleaseProject({
      ...fixture.project,
      buildCaches: [],
      buildInputs: [
        {
          id: 'external-state',
          components: ['fixture'],
          builds: ['fixture-build'],
          async fingerprint() {
            return fingerprint(external);
          },
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        buildInputProviderIds: ['external-state'],
      }),
    });
    await syncSource(options);
    await prepareRelease(options);
    expect(
      (await Bun.file(createReleaseLayout(options).metadataPath).json())
        .buildInputFingerprints,
    ).toEqual({ 'external-state': fingerprint('one') });
    external = 'two';
    await prepareRelease(options);
    const metadata = await Bun.file(createReleaseLayout(options).metadataPath).json();
    expect(metadata.buildInputFingerprints).toEqual({
      'external-state': fingerprint('two'),
    });
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBeNull();
  });

  test('resumes after a post-content build failure without applying content twice', async () => {
    const fixture = await createReleaseFixture();
    const contentPath = path.join(fixture.runtimeRoot, 'state', 'data', 'resume');
    const buildPermit = path.join(fixture.runtimeRoot, 'state', 'data', 'build-permit');
    await mkdir(path.dirname(contentPath), { recursive: true });
    await writeFile(contentPath, 'old');
    let backups = 0;
    let applies = 0;
    const project = defineReleaseProject({
      ...fixture.project,
      buildCaches: [],
      content: {
        id: 'catalog',
        components: ['fixture'],
        buildInputProviderIds: [],
        overwriteScopes: [],
        async inspect() {
          const current = await readFile(contentPath, 'utf8');
          return {
            desiredFingerprint: fingerprint('new'),
            currentFingerprint: fingerprint(current),
            changes: current === 'new' ? [] : ['catalog:update'],
            requiredOverwriteScopes: [],
          };
        },
        async backup() {
          backups += 1;
          return { id: 'resume-backup', digest: fingerprint('old') };
        },
        async apply() {
          applies += 1;
          await writeFile(contentPath, 'new');
        },
      },
      componentCommands: {
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: {
          'fixture-build': {
            executable: 'bun',
            args: [
              '-e',
              `if (!(await Bun.file(${JSON.stringify(buildPermit)}).exists())) throw new Error('build blocked'); await Bun.write('build-output', await Bun.file(${JSON.stringify(contentPath)}).text())`,
            ],
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        contentActions: ['catalog'],
        contentOverwriteScopes: [],
      }),
      processMode: 'filesystem',
    });
    await expect(runRelease(options)).rejects.toThrow('Release build wave 1 failed');
    expect({ backups, applies }).toEqual({ backups: 1, applies: 1 });
    await writeFile(buildPermit, 'go');
    await runRelease(options);
    expect({ backups, applies }).toEqual({ backups: 1, applies: 1 });
    expect(
      await readFile(
        path.join(createReleaseLayout(options).releaseRoot, 'build-output'),
        'utf8',
      ),
    ).toBe('new');
  });

  test('detects external input drift caused during build before candidate sealing', async () => {
    const fixture = await createReleaseFixture();
    const externalPath = path.join(fixture.runtimeRoot, 'state', 'data', 'drift');
    await mkdir(path.dirname(externalPath), { recursive: true });
    await writeFile(externalPath, 'before');
    const project = defineReleaseProject({
      ...fixture.project,
      buildCaches: [],
      buildInputs: [
        {
          id: 'external-state',
          components: ['fixture'],
          async fingerprint() {
            return fingerprint(await readFile(externalPath, 'utf8'));
          },
        },
      ],
      componentCommands: {
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: {
          'fixture-build': {
            executable: 'bun',
            args: [
              '-e',
              `await Bun.write('build-output', 'built'); await Bun.write(${JSON.stringify(externalPath)}, 'after')`,
            ],
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        buildInputProviderIds: ['external-state'],
        buildInputFingerprints: { 'external-state': fingerprint('before') },
      }),
      processMode: 'filesystem',
    });
    await expect(runRelease(options)).rejects.toThrow(
      'External build inputs changed during candidate build',
    );
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBeNull();
  });

  test('bounds transient retries and preserves probe DAG barriers', async () => {
    const fixture = await createReleaseFixture();
    await runRelease(
      ReleaseOptionsSchema.parse({ ...fixture.options, processMode: 'filesystem' }),
    );
    const events: string[] = [];
    let firstCalls = 0;
    const project = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'first',
          phase: 'pre-activation',
          retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 1_000 },
          async verify() {
            firstCalls += 1;
            events.push(`first-${firstCalls}`);
            if (firstCalls === 1) {
              throw new ReleaseProbeFailure('transient-transport', 'hidden');
            }
          },
        },
        {
          id: 'parallel',
          phase: 'pre-activation',
          async verify() {
            events.push('parallel');
          },
        },
        {
          id: 'downstream',
          phase: 'pre-activation',
          dependsOn: ['first', 'parallel'],
          async verify() {
            expect(firstCalls).toBe(2);
            events.push('downstream');
          },
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan: { ...fixtureReleasePlan, probes: ['downstream', 'first', 'parallel'] },
      processMode: 'filesystem',
    });
    const result = await runProbePhase(options, {}, 'pre-activation');
    expect(result.attempts).toEqual({ first: 2, parallel: 1, downstream: 1 });
    expect(events.at(-1)).toBe('downstream');

    let exhaustedCalls = 0;
    const exhaustedProject = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'exhausted',
          phase: 'pre-activation',
          retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 1_000 },
          async verify() {
            exhaustedCalls += 1;
            throw new ReleaseProbeFailure('transient-transport', 'hidden');
          },
        },
      ],
    });
    await expect(
      runProbePhase(
        ReleaseOptionsSchema.parse({
          ...options,
          project: exhaustedProject,
          plan: { ...fixtureReleasePlan, probes: ['exhausted'] },
        }),
        {},
        'pre-activation',
      ),
    ).rejects.toBeInstanceOf(ReleaseProbeFailure);
    expect(exhaustedCalls).toBe(3);

    let semanticCalls = 0;
    const semanticProject = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'semantic',
          phase: 'pre-activation',
          retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 1_000 },
          async verify() {
            semanticCalls += 1;
            throw new ReleaseProbeFailure('semantic', 'wrong status');
          },
        },
      ],
    });
    await expect(
      runProbePhase(
        ReleaseOptionsSchema.parse({
          ...options,
          project: semanticProject,
          plan: { ...fixtureReleasePlan, probes: ['semantic'] },
        }),
        {},
        'pre-activation',
      ),
    ).rejects.toBeInstanceOf(ReleaseProbeFailure);
    expect(semanticCalls).toBe(1);

    let budgetCalls = 0;
    const budgetProject = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'budget',
          phase: 'pre-activation',
          retry: { maxAttempts: 3, backoffMs: [5, 5], budgetMs: 10 },
          async verify() {
            budgetCalls += 1;
            // sleeps: a verification that outlasts its retry budget, which is what the probe must refuse.
            await Bun.sleep(15);
            throw new ReleaseProbeFailure('transient-transport', 'hidden');
          },
        },
      ],
    });
    await expect(
      runProbePhase(
        ReleaseOptionsSchema.parse({
          ...options,
          project: budgetProject,
          plan: { ...fixtureReleasePlan, probes: ['budget'] },
        }),
        {},
        'pre-activation',
      ),
    ).rejects.toBeInstanceOf(ReleaseProbeFailure);
    expect(budgetCalls).toBe(1);

    let defaultCalls = 0;
    const defaultProject = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'default-single-attempt',
          phase: 'pre-activation',
          async verify() {
            defaultCalls += 1;
            throw new ReleaseProbeFailure('transient-transport', 'hidden');
          },
        },
      ],
    });
    await expect(
      runProbePhase(
        ReleaseOptionsSchema.parse({
          ...options,
          project: defaultProject,
          plan: { ...fixtureReleasePlan, probes: ['default-single-attempt'] },
        }),
        {},
        'pre-activation',
      ),
    ).rejects.toBeInstanceOf(ReleaseProbeFailure);
    expect(defaultCalls).toBe(1);
  });
});
