import { describe, expect, test } from 'bun:test';
import { SuccessExitCodesSchema } from '../src/contract/success-exit-codes.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';

/*
 * A Next.js server stops by itself on SIGTERM and exits 143 (130 on SIGINT). Its role's unit
 * declares those codes, so systemd records the stop a release asked for as a success instead of
 * `Result=exit-code`, which the node's capture would write down as a terminal failure. What
 * systemd then does with the line is proved on a real one in
 * `a-declared-stop-exit-code-is-not-a-failure-native.test.ts`.
 */

function unitsOf(roles: ReturnType<typeof nextAppRole>[]) {
  const release = boundManagedApplicationRelease({
    application: {
      id: 'shop',
      scripts: { check: 'check', test: 'test' },
      runtime: {
        runtimeRoot: '/srv/shop',
        environmentFile: '/etc/shop.env',
        launcher: '/usr/local/bin/bun',
        user: 'appuser',
        group: 'appuser',
      },
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      roles,
    },
    project: {
      branch: 'main',
      sshHost: 'prod.example.invalid',
      githubWorkflow: 'deploy.yml',
      repositoryRoot: '/srv/shop/repo.git',
      stateDirectories: ['logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    },
  });
  return createRevisionBoundSystemdUnits({
    project: release.project,
    releaseSha: 'c'.repeat(40),
    issuedPorts: { 'web:PORT': '3001', 'api:PORT': '4001' },
  });
}

const successLines = (contents: string | undefined) =>
  (contents ?? '').split('\n').filter((line) => line.startsWith('SuccessExitStatus='));

describe('a Next.js role counts the exit of the stop it was asked for as clean', () => {
  test('nextAppRole declares 130 and 143 for next start and standalone; a declaration replaces them', () => {
    expect(nextAppRole({ id: 'web' }).successExitCodes).toEqual([130, 143]);
    expect(nextAppRole({ id: 'web', standalone: true }).successExitCodes).toEqual([
      130, 143,
    ]);
    expect(nextAppRole({ id: 'web', successExitCodes: [143] }).successExitCodes).toEqual([
      143,
    ]);
    /* A Bun API does not exit 143 by itself: nothing is declared for it unless it asks. */
    expect(bunApiRole({ id: 'api' }).successExitCodes).toBeUndefined();
    expect(bunApiRole({ id: 'api', successExitCodes: [143] }).successExitCodes).toEqual([
      143,
    ]);
  });

  test('the Next.js unit carries SuccessExitStatus in its [Service] section and a unit that declares none carries no line', () => {
    const units = unitsOf([
      nextAppRole({
        id: 'web',
        unit: 'shop-web.service',
        launcherArgs: ['--bun'],
        resourceBudget: { memoryMb: 1024, cpuPercent: 200 },
      }),
      bunApiRole({ id: 'api', unit: 'shop-api.service' }),
    ]);
    const web = units.find((unit) => unit.unit === 'shop-web.service')?.contents;
    const api = units.find((unit) => unit.unit === 'shop-api.service')?.contents;
    expect(web).toContain('"--bun"');
    expect(web).toContain('/node_modules/.bin/next" "start"');
    expect(successLines(web)).toEqual(['SuccessExitStatus=130 143']);
    const service = (web ?? '').split('[Service]')[1] ?? '';
    expect(service.split('[Install]')[0]).toContain('SuccessExitStatus=130 143');
    expect(service).toContain('KillSignal=SIGTERM');
    /* The negative control: no declaration, no line, so systemd keeps 0 as the only clean code. */
    expect(successLines(api)).toEqual([]);
  });

  test('a declared order or a role declaration renders codes ascending; invalid codes are refused', () => {
    const [web] = unitsOf([
      nextAppRole({ id: 'web', unit: 'shop-web.service', successExitCodes: [143, 1] }),
    ]);
    expect(successLines(web?.contents)).toEqual(['SuccessExitStatus=1 143']);
    for (const codes of [[], [0], [256], [143, 143], [1.5]])
      expect(SuccessExitCodesSchema.safeParse(codes).success).toBe(false);
    expect(() => nextAppRole({ id: 'web', successExitCodes: [143, 143] })).toThrow(
      'success exit codes must be unique',
    );
  });
});
