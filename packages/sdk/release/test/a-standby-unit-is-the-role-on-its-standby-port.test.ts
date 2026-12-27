import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { SystemdProcessBinding } from '../src/adapters/systemd-host-driver.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../src/supervisor/systemd-standby-names.ts';
import { createStandbySystemdUnits } from '../src/supervisor/systemd-standby-units.ts';
import { decodeExecStart } from '../src/supervisor/systemd-unit-values.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const SHA = 'a'.repeat(40);

async function projectWithPort() {
  const fixture = await createReleaseFixture();
  return boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processes: fixture.project.processes.map((process) => ({
      ...process,
      portEnv: ['PORT'],
    })),
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: 'fixture',
            group: 'fixture',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:41000/health',
              timeoutMs: 1_000,
            },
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
}

describe('a standby unit is the role on its standby port', () => {
  test('it is rendered from the canonical unit, on the standby port, with its own binding file and no boot enablement', async () => {
    const project = await projectWithPort();
    const issuedPorts = { PORT: '41000' };
    const [canonical] = createRevisionBoundSystemdUnits({
      project,
      releaseSha: SHA,
      issuedPorts,
    });
    const [standby, ...more] = createStandbySystemdUnits({
      project,
      releaseSha: SHA,
      issuedPorts,
      standbyPorts: { PORT: '41001' },
    });
    expect(more).toEqual([]);
    if (!canonical || !standby) throw new Error('both units are rendered');
    expect(standby.unit).toBe('fixture-api-standby.service');
    expect(standby.artifactRelativePath).toBe(
      '.release/systemd/fixture-api-standby.service',
    );
    expect(canonical.contents).toContain('Environment="PORT=41000"');
    expect(standby.contents).toContain('Environment="PORT=41001"');
    expect(standby.contents).not.toContain('PORT=41000');
    expect(standby.contents).toContain('fixture-api.standby.environment');
    expect(canonical.contents).toContain('fixture-api.environment');
    expect(canonical.contents).toContain('[Install]');
    expect(standby.contents).not.toContain('[Install]');
    /* The same command under a name of its own: both processes run while a release changes over. */
    expect(decodeExecStart(standby.contents)?.argv).toEqual(
      decodeExecStart(canonical.contents)?.argv,
    );
    expect(path.basename(standby.named?.link ?? '')).toBe('fixture-api-standby');
    expect(standby.sha256).not.toBe(canonical.sha256);
  });

  test('a release whose node issued no standby port has no standby unit', async () => {
    const project = await projectWithPort();
    const cases: Array<Readonly<Record<string, string>> | undefined> = [
      undefined,
      {},
      { OTHER_PORT: '41001' },
    ];
    for (const standbyPorts of cases)
      expect(
        createStandbySystemdUnits({
          project,
          releaseSha: SHA,
          issuedPorts: { PORT: '41000' },
          standbyPorts,
        }),
      ).toEqual([]);
  });

  test('the standby of a service unit is named beside it, and only a service unit has one', () => {
    expect(standbySystemdUnit('shop-web.service')).toBe('shop-web-standby.service');
    expect(() => standbySystemdUnit('shop-web.socket')).toThrow(
      'a standby unit is derived from a service unit',
    );
  });

  test("a role named in the standby namespace is refused by name, so no standby takes another role's unit", () => {
    const boot: SystemdProcessBinding['boot'] = {
      launcher: '/usr/bin/bun',
      user: 'fixture',
      group: 'fixture',
      probe: { kind: 'http', url: 'http://127.0.0.1:41000/health', timeoutMs: 1_000 },
    };
    /* `api-standby.service` beside `api.service` is the unit the standby of `api` takes. */
    expect(() =>
      createSystemdSupervisor({
        processes: {
          api: { unit: 'api.service', boot },
          'api-standby': { unit: 'api-standby.service', boot },
        },
      }),
    ).toThrow(
      'systemd-role-name-reserved: api-standby.service ends with -standby.service',
    );
    /* The binding environment of the standby of `api` is written as `api.standby`. */
    expect(() =>
      createSystemdSupervisor({
        processes: { 'api.standby': { unit: 'api-blue.service', boot } },
      }),
    ).toThrow('systemd-role-name-reserved: api.standby ends with .standby');
    /* The control: two roles outside the namespace, and their four units are four. */
    createSystemdSupervisor({
      processes: {
        api: { unit: 'api.service', boot },
        'api-blue': { unit: 'api-blue.service', boot },
      },
    });
    const units = ['api.service', 'api-blue.service'];
    expect(new Set([...units, ...units.map(standbySystemdUnit)]).size).toBe(4);
  });
});
