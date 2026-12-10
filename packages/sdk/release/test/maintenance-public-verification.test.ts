import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ReleaseProbePhaseSchema } from '../src/contract/probe-phase.ts';
import { ReleaseVerificationSchema } from '../src/engine/evidence-schema.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  MaintenanceFixtureConfigurationSchema,
  MaintenanceFixtureStateSchema,
} from './fixtures/maintenance-verification-config.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const DataSchema = z.object({
  schema: z.string(),
  items: z.array(z.object({ id: z.number(), value: z.string() })),
});

const { fixture, invoke, result } = maintenanceNativeFixture();

describe('native maintenance public verification', () => {
  test('proves protected runtime, exits real HTTP 503, then verifies the ordinary public URL', async () => {
    const f = await fixture();
    const invocation = await invoke(f);
    if (invocation.code !== 0)
      throw new Error(`${invocation.stderr}\n${invocation.stdout.slice(-6000)}`);
    const r = await result(f);
    expect(r.attempt.status).toBe('verified');
    expect(r.maintenance.status).toBe('exited');
    expect(r.maintenance.verification).toMatchObject({
      sha: f.sha,
      public: { status: 'passed', failure: null },
    });
    expect(r.attempt.database.maintenance).toEqual(r.maintenance);
    expect(r.state.migrations).toBe(1);
    expect(r.events.indexOf('quiesce')).toBeLessThan(r.events.indexOf('backup'));
    expect(r.events.indexOf('restore-verified')).toBeLessThan(
      r.events.indexOf('activate'),
    );
    expect(r.events.indexOf('local:active:200')).toBeLessThan(r.events.indexOf('exit'));
    expect(r.events.indexOf('exit')).toBeLessThan(
      r.events.indexOf('public:inactive:200'),
    );
    expect(r.events.some((event) => event.startsWith('public:active'))).toBeFalse();
    const backup = r.maintenance.backup;
    if (!backup) throw new Error('Backup evidence missing');
    expect(
      DataSchema.parse(JSON.parse(await readFile(`${backup.id}.restored`, 'utf8'))),
    ).toEqual({
      schema: 'old',
      items: [
        { id: 1, value: 'complete fixture data' },
        { id: 2, value: 'second row' },
      ],
    });
    const verification = ReleaseVerificationSchema.parse(
      JSON.parse(
        await readFile(
          path.join(f.runtimeRoot, 'state/runtime/verification.json'),
          'utf8',
        ),
      ),
    );
    expect(verification.probes).toEqual({ local: 'passed', public: 'passed' });
  }, 120_000);

  test('a fresh public failure updates the terminal attempt and requires repair without another mutation', async () => {
    const f = await fixture('fresh-public');
    const invocation = await invoke(f);
    expect(invocation.code).toBe(1);
    expect(`${invocation.stdout}\n${invocation.stderr}`).toContain('returned 503');
    const r = await result(f);
    expect(r.events).toContain('public:inactive:200');
    expect(r.events).toContain('public:inactive:503');
    expect(r.state.surface).toBe('inactive');
    expect(r.state.migrations).toBe(1);
    expect(r.maintenance.verification?.public.status).toBe('failed');
    expect(r.attempt.database.maintenance).toEqual(r.maintenance);
    expect(r.attempt.status).toBe('failed');
    expect(r.attempt.recovery).toBe('manual-required');
    expect(r.attempt.recoverySteps.join(' ')).toContain('do not repeat');
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
    expect((await invoke(f, 'verify-evidence')).code).toBe(0);
    expect((await result(f)).state.migrations).toBe(1);
    expect((await result(f)).maintenance.verification?.public.status).toBe('passed');
  }, 120_000);

  test('a generated selective plan includes protected prerequisites without selecting their component', async () => {
    const f = await fixture();
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalProbes: ['public'],
        databaseInputs: ['runtime/**'],
        components: [
          { id: 'readiness', inputs: ['ready/**'], probes: ['local'] },
          {
            id: 'runtime',
            inputs: ['runtime/**'],
            gates: ['fixture-gate'],
            builds: ['fixture-build'],
            outputs: ['build-output'],
            processes: [f.config.process.name],
          },
        ],
      },
      gateDefinitions: { 'fixture-gate': { phase: 'validate', dependsOn: [] } },
      probeDefinitions: [{ id: 'local' }, { id: 'public', dependsOn: ['local'] }],
      changedPaths: ['runtime/main.ts'],
    });
    expect(plan.probes).toEqual(['local', 'public']);
    expect(plan.components).toEqual(['runtime']);
    const config = { ...f.config, plan };
    await writeFile(f.configFile, JSON.stringify(config));
    const invocation = await invoke({ ...f, config });
    if (invocation.code !== 0) throw new Error(invocation.stderr);
    const r = await result(f);
    expect(r.attempt.status).toBe('verified');
    expect(r.events.indexOf('local:active:200')).toBeLessThan(r.events.indexOf('exit'));
    expect(r.events.indexOf('exit')).toBeLessThan(
      r.events.indexOf('public:inactive:200'),
    );
    expect(r.state.migrations).toBe(1);
    const malformed = { ...f.config, plan: { ...plan, probes: ['public'] } };
    const untouched = await fixture();
    const badConfig = { ...untouched.config, plan: malformed.plan };
    await writeFile(untouched.configFile, JSON.stringify(badConfig));
    const rejected = await invoke({ ...untouched, config: badConfig });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain('Selected probe dependency is missing: local');
    const state = MaintenanceFixtureStateSchema.parse(
      JSON.parse(await readFile(untouched.config.stateFile, 'utf8')),
    );
    expect(state.migrations).toBe(0);
    expect(state.surface).toBe('inactive');
    expect(await readFile(untouched.config.eventsFile, 'utf8')).toBe('');
  }, 120_000);

  for (const [fault, cause] of Object.entries({
    local: 'returned 503',
    sha: 'release',
    output: 'output digest changed',
    exit: 'Fixture exit failed',
    public: 'returned 503',
    'public-identity': 'release',
  })) {
    test(`${fault} fails without claiming successful verification`, async () => {
      const f = await fixture(
        MaintenanceFixtureConfigurationSchema.shape.fault.parse(fault),
      );
      const invocation = await invoke(f);
      expect(invocation.code).toBe(1);
      expect(`${invocation.stdout}\n${invocation.stderr}`).toContain(cause);
      const r = await result(f);
      expect(r.attempt.status).toBe('failed');
      expect(r.attempt.recovery).toBe('manual-required');
      expect(r.state.migrations).toBe(1);
      const publicFailure = fault === 'public' || fault === 'public-identity';
      if (publicFailure) {
        expect(r.state.surface).toBe('inactive');
        expect(r.maintenance.status).toBe('exited');
        expect(r.maintenance.verification?.public.status).toBe('failed');
        expect(r.attempt.probeAttemptEvidence.local?.[0]?.outcome).toBe('passed');
        expect(r.attempt.probeAttemptEvidence.public?.[0]?.outcome).toBe('failed');
        await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
        const repaired = await invoke(f, 'verify-evidence');
        if (repaired.code !== 0) throw new Error(repaired.stderr);
        expect((await result(f)).maintenance.verification?.public.status).toBe('passed');
        expect((await result(f)).state.migrations).toBe(1);
      } else {
        expect(r.state.surface).toBe('active');
        expect(r.maintenance.status).toBe('manual-required');
        expect(r.events.some((event) => event.startsWith('public:'))).toBeFalse();
        expect(r.events).not.toContain('exit');
        expect((await invoke(f)).code).toBe(1);
        expect((await result(f)).state.migrations).toBe(1);
      }
    }, 120_000);
  }

  test('a failed restored backup recovers before any migration or public verification', async () => {
    const f = await fixture('backup');
    expect((await invoke(f)).code).toBe(1);
    const r = await result(f);
    expect(r.state.migrations).toBe(0);
    expect(r.state.surface).toBe('inactive');
    expect(r.maintenance.status).toBe('recovered');
    expect(r.events).toContain('recover-before-mutation');
    expect(r.events.some((event) => event.startsWith('public:'))).toBeFalse();
  }, 120_000);

  test('public dependencies may follow protected checks; reverse and cyclic declarations fail', async () => {
    const f = await createReleaseFixture();
    const verify = async () => undefined;
    const local = {
      id: 'local',
      phase: ReleaseProbePhaseSchema.parse('post-activation'),
      verify,
    };
    const publicProbe = {
      id: 'public',
      phase: ReleaseProbePhaseSchema.parse('public'),
      dependsOn: ['local'],
      verify,
    };
    expect(() =>
      boundReleaseProject({ ...f.project, probes: [local, publicProbe] }),
    ).not.toThrow();
    expect(() =>
      boundReleaseProject({
        ...f.project,
        probes: [{ ...local, dependsOn: ['public'] }, publicProbe],
      }),
    ).toThrow('crosses phases');
    expect(() =>
      boundReleaseProject({
        ...f.project,
        probes: [local, { ...publicProbe, dependsOn: ['public'] }],
      }),
    ).toThrow('cycle');
  });
});
