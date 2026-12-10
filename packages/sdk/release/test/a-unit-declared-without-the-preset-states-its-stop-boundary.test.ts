import { describe, expect, test } from 'bun:test';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function unitWith(stopTimeoutMs: number | undefined): Promise<string> {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: 'fixture',
            group: 'fixture',
            ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }),
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  const unit = createRevisionBoundSystemdUnits({
    issuedPorts: undefined,
    project,
    releaseSha: fixture.sha,
  })[0];
  if (!unit) throw new Error('Managed unit was not rendered');
  return unit.contents;
}

/* An application that drains for a minute is killed mid-drain under a 30-second boundary. */
describe('a unit declared without the preset states its stop boundary', () => {
  test('a declared boundary becomes TimeoutStopSec', async () => {
    expect(await unitWith(70_000)).toContain('TimeoutStopSec=70000ms');
  });

  test('without one the default stays', async () => {
    expect(await unitWith(undefined)).toContain('TimeoutStopSec=30000ms');
  });
});
