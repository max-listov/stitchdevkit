import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type DevStandDeclarationInput,
  DevStandDeclarationSchema,
  defineDevStand,
} from '../src/dev-stand/contract.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import {
  createMockHost,
  defaultSnapshot,
  expectRefusalCode,
  okOutcome,
} from './fixtures/dev-stand-launcher-host.ts';

type RoleInput = DevStandDeclarationInput['roles'][number];

const role = (id: string, extra: Partial<RoleInput> = {}): RoleInput => ({
  id,
  command: { executable: 'bun', args: ['run', id] },
  memoryPause: { mode: 'keep', reason: `${id} role` },
  ...extra,
});

const unitOf = (id: string) => `cond-${id}-dev.service`;

/**
 * A host whose systemctl records what it starts and restarts, whose jobs end as `jobExit` says,
 * and whose readiness probe of `api` answers only once `apiHealthyAfter` probes have been made.
 */
async function conditionHost(input: { jobExit?: number; apiHealthyAfter?: number } = {}) {
  const events: string[] = [];
  let apiProbes = 0;
  const host = await createMockHost();
  const ordinarySystemctl = host.driver.runSystemctl;
  host.driver.runSystemctl = async (args, options) => {
    const action = args[0];
    const units = args.slice(args.indexOf('--') + 1);
    if (action === 'start' || action === 'restart') {
      for (const unit of units) {
        events.push(`${action} ${unit}`);
        if (unit === unitOf('migrate')) {
          const ok = (input.jobExit ?? 0) === 0;
          host.snapshots.set(
            unit,
            defaultSnapshot(unit, {
              loadState: 'loaded',
              activeState: ok ? 'active' : 'failed',
              subState: ok ? 'exited' : 'failed',
              result: ok ? 'success' : 'exit-code',
            }),
          );
          if (!ok) return { ...okOutcome('', 'job failed'), exitCode: 1 };
          continue;
        }
        host.snapshots.set(
          unit,
          defaultSnapshot(unit, {
            loadState: 'loaded',
            activeState: 'active',
            subState: 'running',
            mainPid: 4000,
          }),
        );
      }
      return okOutcome();
    }
    return await ordinarySystemctl(args, options);
  };
  host.driver.probeHttp = async (url) => {
    if (url.includes(':3001')) {
      apiProbes += 1;
      const ok = apiProbes > (input.apiHealthyAfter ?? 0);
      if (ok) events.push('api healthy');
      return { ok, status: ok ? 200 : 503 };
    }
    return { ok: true, status: 200 };
  };
  return { host, events };
}

const api = role('api', {
  readiness: { kind: 'http', url: 'http://127.0.0.1:3001/health', timeoutMs: 20_000 },
});

describe('a dev stand role starts on the condition it waits for', () => {
  test('a role waiting for healthy starts after its provider passed its check, one waiting for started does not wait for it', async () => {
    const { host, events } = await conditionHost({ apiHealthyAfter: 3 });
    const declaration = defineDevStand({
      id: 'cond',
      roles: [
        api,
        role('web', { dependsOn: [{ role: 'api', condition: 'healthy' }] }),
        role('watcher', { dependsOn: [{ role: 'api', condition: 'started' }] }),
      ],
    });
    const up = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    const at = (event: string) => events.indexOf(event);
    expect(at(`start ${unitOf('api')}`)).toBeGreaterThanOrEqual(0);
    expect(at(`start ${unitOf('watcher')}`)).toBeLessThan(at('api healthy'));
    expect(at(`start ${unitOf('web')}`)).toBeGreaterThan(at('api healthy'));
    expect(up.readyRoles).toContain('web');
  });

  test('a bare dependency still waits for health, as it always did', async () => {
    const { host, events } = await conditionHost({ apiHealthyAfter: 2 });
    const declaration = defineDevStand({
      id: 'cond',
      roles: [api, role('web', { dependsOn: ['api'] })],
    });
    await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(events.indexOf(`start ${unitOf('web')}`)).toBeGreaterThan(
      events.indexOf('api healthy'),
    );
  });

  test('a job that ends well is waited on before the roles that need it start', async () => {
    const { host, events } = await conditionHost();
    const declaration = defineDevStand({
      id: 'cond',
      roles: [role('migrate', { job: {} }), role('web', { dependsOn: ['migrate'] })],
    });
    const up = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(events).toEqual([`start ${unitOf('migrate')}`, `start ${unitOf('web')}`]);
    expect(up.completedJobs).toEqual(['migrate']);
    const unit = await readFile(path.join(host.unitDir, unitOf('migrate')), 'utf8');
    expect(unit).toContain(
      'Type=oneshot\nRemainAfterExit=yes\nTimeoutStartSec=600000ms\n',
    );
    expect(unit).not.toContain('Restart=');
  });

  test('a job that exits non-zero stops the stand coming up with its result and its log, and starts nothing after it', async () => {
    const { host, events } = await conditionHost({ jobExit: 1 });
    const declaration = defineDevStand({
      id: 'cond',
      roles: [role('migrate', { job: {} }), role('web', { dependsOn: ['migrate'] })],
    });
    const refused = await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
        }),
      'dev-stand-job-failed',
    );
    expect(refused.message).toContain('job "migrate"');
    expect(refused.message).toContain('result exit-code');
    expect(refused.message).toContain('line-1\nline-2');
    expect(events).toEqual([`start ${unitOf('migrate')}`]);
    expect(host.journalCaptureCalls).toContainEqual([
      '-u',
      unitOf('migrate'),
      '-n',
      '20',
      '-o',
      'cat',
    ]);
  });

  test('a change to one role of a running stand restarts that role and no other', async () => {
    const { host, events } = await conditionHost();
    const declared = (port: string) =>
      defineDevStand({
        id: 'cond',
        roles: [
          api,
          role('web', { dependsOn: ['api'], environment: { PORT: port } }),
          role('worker'),
        ],
      });
    await upDevStand({
      declaration: declared('3000'),
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    events.length = 0;
    const second = await upDevStand({
      declaration: declared('3100'),
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(second.restartedUnits).toEqual([unitOf('web')]);
    expect(events.filter((event) => event.startsWith('restart '))).toEqual([
      `restart ${unitOf('web')}`,
    ]);
    expect(second.applied?.units.map((entry) => [entry.roleId, entry.action])).toEqual([
      ['api', 'unchanged'],
      ['web', 'updated'],
      ['worker', 'unchanged'],
    ]);
  });
});

describe('a dependency condition the role it names cannot answer', () => {
  const refusal = (roles: DevStandDeclarationInput['roles']) => {
    const parsed = DevStandDeclarationSchema.safeParse({ id: 'cond', roles });
    return parsed.success
      ? null
      : parsed.error.issues.map((issue) => issue.message).join('; ');
  };

  test('is refused by name, and so is a job declaring what only a running process has', () => {
    expect(
      refusal([
        role('migrate', { job: {} }),
        role('web', { dependsOn: [{ role: 'migrate', condition: 'healthy' }] }),
      ]),
    ).toContain('a job is waited on until it is completed-successfully');
    expect(
      refusal([
        api,
        role('web', {
          dependsOn: [{ role: 'api', condition: 'completed-successfully' }],
        }),
      ]),
    ).toContain('which only a job role does');
    expect(
      refusal([
        role('migrate', {
          job: {},
          readiness: { kind: 'http', url: 'http://127.0.0.1:1/', timeoutMs: 1_000 },
        }),
      ]),
    ).toContain('is a job and declares readiness');
    expect(
      refusal([
        role('migrate', { job: {}, memoryPause: { mode: 'pausable', reason: 'x' } }),
      ]),
    ).toContain("declare memoryPause.mode 'keep'");
    expect(
      refusal([role('migrate', { job: {} }), role('web', { dependsOn: ['migrate'] })]),
    ).toBeNull();
  });
});
