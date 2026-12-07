import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { runDeploymentRetireCli } from '../src/deployment/retire-cli.ts';
import { readDeploymentRetirement } from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { INSTALLED_COMMAND_SOURCES } from '../src/host-apps/install.ts';
import { runNodeMulticall } from '../src/node/commands/multicall-cli.ts';
import { NODE_MULTICALL_COMMANDS } from '../src/node/commands/multicall-commands.ts';

const tempRoot = temporaryRoots();

const PACKAGE_ROOT = path.resolve(import.meta.dir, '../..');

/**
 * A node profile pointing at a state root this test owns, so nothing here can
 * read or touch the machine the test runs on.
 */
async function isolatedNode(): Promise<{ nodeRoot: string; stateRoot: string }> {
  const nodeRoot = await tempRoot('devkit-installed-commands-');
  const stateRoot = path.join(nodeRoot, 'var/lib/stitchdevkit/apps');
  await mkdir(stateRoot, { recursive: true });
  const profileFile = path.join(nodeRoot, 'etc/stitchdevkit/apps-profile.json');
  await mkdir(path.dirname(profileFile), { recursive: true });
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot,
    })}\n`,
  );
  return { nodeRoot, stateRoot };
}

async function run(
  source: string,
  args: readonly string[],
  environment: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { exitCode, stdout, stderr } = await runProcess(
    [process.execPath, Bun.resolveSync(`./${source}`, PACKAGE_ROOT), ...args],
    PACKAGE_ROOT,
    { exact: true, environmentWith: environment },
  );
  return { exitCode, stdout, stderr };
}

/**
 * The gate that was missing, and the reason two shipped commands did nothing.
 *
 * `node-surface-read` and `deployment-retire` were compiled into binaries with
 * no entry point at all: run them and they printed nothing and exited zero,
 * while the release notes called one of them "a command an operator can run".
 * Every test pointed at the exported function inside, and a function is not a
 * command.
 *
 * So this runs each command the installer ships, as its own process, and
 * demands the one property a command cannot fake: it answers. Silence with a
 * zero exit is the specific failure being excluded — worse than an error,
 * because an error is visible.
 */
describe('every installed command answers when it is run', () => {
  const bounded: Record<string, readonly string[]> = {
    apps: ['list'],
    devkit: ['--help'],
    'devkit-dev': ['--help'],
    /*
     * No owner-issued reference means a typed refusal before any receipt is
     * selected. This proves the installed entry point without granting a path.
     */
    'node-maintenance-receipt-read': [],
    'node-locator-read': ['--project', 'absent-project'],
    /*
     * Retirement is the one verb here. It is invoked with no deployment named,
     * so what is proven is that the entry point exists and refuses — nothing on
     * any machine is retired by this gate.
     */
    'deployment-retire': [],
    /*
     * Registration names no runtime root here, so what is proven is that the
     * entry point exists and refuses. Nothing on any machine is registered by
     * this gate.
     */
    'deployment-register': [],
    'node-observation-sources-read': [],
    /*
     * No owner-issued reference means a typed refusal. The entry point reads
     * no caller-selected path and cannot attach to a run by accident.
     */
    'node-release-log-follow': [],
    /*
     * The switch, so the gate proves the entry point without clearing a record
     * anywhere: a dry run writes nothing by construction.
     */
    'node-abandoned-runs': ['--dry-run'],
    /*
     * The check, so the gate proves the entry point without installing a
     * surface: a dry run resolves the authority and reports, and an isolated
     * node is unbound, so it reports that and stops.
     */
    'node-surface-update': ['--check'],
    /*
     * The check, so the gate proves the entry point without writing a
     * declaration or touching a wire configuration. An isolated node declares no
     * callers, so what is proven is that it says so rather than printing
     * nothing.
     */
    'node-service-declare': ['--check'],
    /* The same question asked of the inverse: an isolated node publishes no application service. */
    'node-service-withdraw': ['--service', 'stitchdevkit.example', '--check'],
    /* A read of what an isolated node publishes: it has no policy, and says so. */
    'node-wire-service-status': [],
    /*
     * A withdrawal that is only asked about: an isolated node holds no
     * declaration, so it answers `absent` and removes nothing.
     */
    'node-unit-declare': ['--remove', 'example/nothing', '--check'],
    /*
     * No operation named, so what is proven is that the entry point lists its
     * operations and writes nothing.
     */
    'node-epoch': [],
    /* An isolated node owns no route logs, so it says so and rotates nothing. */
    'node-log-rotate': [],
    /* Read-only status of dev stands: an isolated node declares none and prints JSON. */
    'node-dev-stand': ['status', '--json'],
    /* Inspecting active node policy on an isolated node: prints absent files and writes nothing. */
    'node-policy': ['show'],
    /* Read-only stand pause inspection on an isolated node: reports unmanaged and writes nothing. */
    'node-stand-pauses-read': [],
    /* A read of retention state: an isolated node's catalog names no deployment, so no root is read. */
    'node-release-gc-status': [],
    /* Discovery is bounded and launches no workload. */
    'node-workload-run': ['--describe'],
    /*
     * A deployment an isolated node does not follow: the command refuses by that cause
     * (`source-unknown`) and seals nothing.
     */
    'observation-journal-reseal': [
      '--project',
      'example',
      '--deployment',
      'primary',
      '--environment',
      'production',
    ],
    /*
     * Named with no run to record, so what is proven is that the entry point
     * exists and refuses. Nothing is written to any ledger by this gate.
     */
    'publication-observe': [],
    /* No verb means a visible refusal and cannot declare or reconcile anything. */
    'publication-candidate': [],
    /* A read of the ledger: an isolated node has published nothing and says so. */
    'publication-runs-read': ['--format', 'human'],
    /*
     * A fold of this node's own lane. An isolated node has released nothing, so
     * what is proven is that the walk reaches an empty lane and says so rather
     * than printing nothing — the failure mode this command exists to remove.
     */
    'node-release-runs-read': ['--format', 'human'],
  };

  test('every compiled command prints an answer instead of exiting silently', async () => {
    const entries = Object.entries(INSTALLED_COMMAND_SOURCES).filter(
      ([name]) => name !== 'event-capture' && name !== 'node-read-service',
    );
    const batchSize = 5;
    for (let index = 0; index < entries.length; index += batchSize) {
      const settled = await Promise.allSettled(
        entries.slice(index, index + batchSize).map(async ([name, source]) => {
          const args = bounded[name];
          if (!args) {
            throw new Error(`installed command has no bounded invocation: ${name}`);
          }
          const node = await isolatedNode();
          const outcome = await run(source, args, {
            [NODE_ROOT_ENVIRONMENT]: node.nodeRoot,
          });
          const answered = `${outcome.stdout}${outcome.stderr}`.trim();
          expect(answered.length, `${name} exited silently`).toBeGreaterThan(0);
          /* The failure this exists to catch, stated as itself. */
          expect(
            outcome.exitCode === 0 && outcome.stdout.trim() === '',
            `${name} exited 0 with empty stdout`,
          ).toBeFalse();
        }),
      );
      const failures = settled.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, 'installed command batch checks failed');
      }
    }
  }, 120_000);

  /*
   * The list is the installer's own, so a command added tomorrow is covered the
   * day it is added rather than the day someone remembers this file.
   */
  test('covers every command the installer compiles', () => {
    expect(Object.keys(INSTALLED_COMMAND_SOURCES).sort()).toEqual(
      [...Object.keys(bounded), 'event-capture', 'node-read-service'].sort(),
    );
  });

  test('the installed multicall binary dispatches every compiled command name', () => {
    expect(Object.keys(INSTALLED_COMMAND_SOURCES).sort()).toEqual(
      [...NODE_MULTICALL_COMMANDS].sort(),
    );
  });

  /*
   * The dispatcher loads each command on demand, so a command no other test
   * imports is reached only through it — and it has to be reached, or nothing
   * proves its name still leads to its module.
   */
  test('the dispatcher reaches the maintenance receipt read and its argument boundary', async () => {
    const errors: string[] = [];
    expect(
      await runNodeMulticall({
        command: 'node-maintenance-receipt-read',
        args: [],
        writeError: (text) => errors.push(text),
      }),
    ).toBe(2);
    expect(errors.join('')).toBe(
      'node-maintenance-receipt-read: --reference is required\nnode-maintenance-receipt-read --help prints its usage\n',
    );
  });

  test('a node command answers --help and a refused command line with its usage, not a stack', async () => {
    const out: string[] = [];
    const errors: string[] = [];
    const call = (command: string, args: string[]) =>
      runNodeMulticall({
        command,
        args,
        write: (text) => out.push(text),
        writeError: (text) => errors.push(text),
      });
    expect(await call('node-wire-service-status', ['-h'])).toBe(0);
    out.length = 0;
    expect(await call('node-wire-service-status', ['--help'])).toBe(0);
    expect(out.join('')).toBe(
      'usage: node-wire-service-status\noptions: none\nexample: node-wire-service-status\nexit: 0 answered, 1 the command failed, 2 the command line was refused\n',
    );
    for (const args of [['ingest'], ['--service', 'ingest']]) {
      errors.length = 0;
      expect(await call('node-wire-service-status', args)).toBe(2);
      expect(errors.join('')).toStartWith(
        `node-wire-service-status: Unsupported option: ${args[0]}\nusage: node-wire-service-status\n`,
      );
      expect(errors.join('')).not.toContain('    at ');
    }
    errors.length = 0;
    expect(await call('node-workload-run', ['--help'])).toBe(0);
    expect(out.at(-1)).toContain(
      'example: node-workload-run --request <value> --result <value>',
    );
    /* The payload's own codes are passed through, so the launcher refuses with `refused`. */
    expect(await call('node-workload-run', ['--result', '/a', '--request', '/b'])).toBe(
      125,
    );
    expect(errors.join('')).toContain('in this order, name two distinct absolute files');
    expect(await call('node-read-service', ['--help'])).toBe(0);
    expect(out.at(-1)).toContain('usage: node-read-service [options]');
    expect(await call('publication-candidate', ['declare', '--observer', ''])).toBe(2);
    expect(errors.join('')).toContain('publication-candidate: --observer: ');
    errors.length = 0;
    expect(
      await call('deployment-retire', [
        '--project',
        'shop',
        '--environment',
        'production',
      ]),
    ).toBe(2);
    expect(errors.join('')).toContain(
      'deployment-retire: --deployment names the deployment to retire',
    );
    errors.length = 0;
    expect(
      await call('node-release-log-follow', ['--reference', 'x', '--max-bytes', '0']),
    ).toBe(2);
    expect(errors.join('')).toContain(
      'node-release-log-follow: --max-bytes takes <positive integer>, not "0"',
    );
    errors.length = 0;
    for (const [command, args, said] of [
      [
        'node-surface-update',
        ['--hold', 'x', '--unhold'],
        '--hold and --unhold are opposites',
      ],
      ['node-unit-declare', [], 'takes exactly one of --declaration, --remove'],
      ['node-policy', [], 'subcommand is required'],
      ['node-policy', ['write'], 'write requires --from <directory> or --file <file>'],
      ['node-policy', ['set'], 'set requires at least one'],
      [
        'node-unit-declare',
        ['--remove', 'r'.repeat(201)],
        'node-unit-declare: --remove: ',
      ],
      [
        'deployment-register',
        ['--runtime-root', '/srv/x', '--ports', 'api=x'],
        '--ports takes VARIABLE=port pairs',
      ],
      [
        'deployment-register',
        ['--runtime-root', '/srv/x', '--ports', 'API=1=2'],
        '--ports takes VARIABLE=port pairs',
      ],
      [
        'node-surface-update',
        ['--hold', 'x'.repeat(600)],
        'node-surface-update: --hold: ',
      ],
      [
        'deployment-retire',
        [
          '--project',
          'shop',
          '--deployment',
          'primary',
          '--environment',
          'production',
          '--reason',
          'r',
          '--remove-data',
          'maybe',
        ],
        'deployment-retire: --remove-data: ',
      ],
      /* The library's own commands print their refusal themselves; the code is what is shared. */
      ['node-epoch', ['--bogus'], ''],
      ['node-epoch', ['subject'], ''],
    ] satisfies [string, string[], string][]) {
      errors.length = 0;
      expect(`${command} ${await call(command, args)}`).toBe(`${command} 2`);
      expect(errors.join('')).toContain(said);
    }
    errors.length = 0;
    expect(await call('publication-candidate', ['--help'])).toBe(0);
    expect(out.at(-1)).toContain('usage: publication-candidate declare|reconcile');
    errors.length = 0;
    expect(await call('node-release-gc-status', ['--runtime-root'])).toBe(2);
    expect(errors.join('')).toContain(
      'Every option requires one value\nusage: node-release-gc-status [options]\noptions:\n  --runtime-root <value>\n',
    );
  });

  test('every node command answers --help and -h with its usage and code 0', async () => {
    let printed = '';
    const record = (value: unknown) => {
      printed += String(value);
      return true;
    };
    const quiet = spyOn(console, 'log').mockImplementation(record);
    const stdout = spyOn(process.stdout, 'write').mockImplementation(record);
    const answered: Record<string, string> = {};
    try {
      for (const flag of ['--help', '-h'])
        for (const command of NODE_MULTICALL_COMMANDS) {
          printed = '';
          const code = await runNodeMulticall({
            command,
            args: [flag],
            write: record,
            writeError: record,
          });
          answered[`${command} ${flag}`] =
            `${code} ${/usage/i.test(printed) && printed.includes(command) ? 'usage' : printed.slice(0, 80)}`;
        }
    } finally {
      quiet.mockRestore();
      stdout.mockRestore();
    }
    expect(answered).toEqual(
      Object.fromEntries(
        ['--help', '-h'].flatMap((flag) =>
          NODE_MULTICALL_COMMANDS.map((command) => [`${command} ${flag}`, '0 usage']),
        ),
      ),
    );
  });

  test('a node command run from its own file fails in one line, and with its stack when debugging', async () => {
    const entry = path.join(
      import.meta.dir,
      '../src/node/service/wire-service-status-cli.ts',
    );
    const nodeRoot = await tempRoot('node-command-failure-');
    const run = (environment: Record<string, string>) =>
      runProcess([process.execPath, entry], process.cwd(), {
        environmentWith: { [NODE_ROOT_ENVIRONMENT]: nodeRoot, ...environment },
        timeoutMs: 30_000,
      });
    const help = await runProcess([process.execPath, entry, '--help'], process.cwd(), {
      timeoutMs: 30_000,
    });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toStartWith('usage: node-wire-service-status');
    const quiet = await run({ DEVKIT_DEBUG: '' });
    expect(quiet.exitCode).toBe(1);
    expect(quiet.stderr.trim().split('\n')).toHaveLength(1);
    expect(quiet.stderr).toStartWith('node-wire-service-status: ');
    const debugging = await run({ DEVKIT_DEBUG: '1' });
    expect(debugging.exitCode).toBe(1);
    expect(debugging.stderr).toContain('    at ');
  });

  test('the multicall dispatcher reaches live follow and preserves its typed request boundary', async () => {
    const errors: string[] = [];
    expect(
      await runNodeMulticall({
        command: 'node-release-log-follow',
        args: ['--reference', 'not-an-owner-reference'],
        writeError: (text) => errors.push(text),
      }),
    ).toBe(2);
    expect(errors.join('')).toContain(
      'node-release-log-follow: the follow request is refused at reference',
    );
  });
});

/**
 * The command that had no driver, exercised as far as a test may take it: the
 * order, the checkpoint and the record are proven here, and nothing on any real
 * machine is touched because the driver is the node's only through the profile.
 */
describe('the retirement command retires', () => {
  test('walks the fixed order and leaves a tombstone', async () => {
    const node = await isolatedNode();
    const called: string[] = [];
    const code = await runDeploymentRetireCli({
      args: [
        '--project',
        'legacy-shop',
        '--deployment',
        'primary',
        '--environment',
        'production',
        '--reason',
        'decommissioned',
      ],
      stateRoot: node.stateRoot,
      driver: {
        async removeRoute() {
          called.push('route');
        },
        async stopProcesses() {
          called.push('processes');
        },
        async removeUnits() {
          called.push('units');
        },
        async unregister() {
          called.push('catalog');
        },
      },
      write: () => undefined,
    });

    expect(code).toBe(0);
    /* Traffic stops before the ability to serve it does. */
    expect(called).toEqual(['route', 'processes', 'units', 'catalog']);
    const record = await readDeploymentRetirement(node.stateRoot, {
      schemaVersion: 1,
      projectId: 'legacy-shop',
      deploymentId: 'primary',
      environment: 'production',
    });
    expect(record).toMatchObject({ completedAt: expect.any(String), stoppedAt: null });
  });

  test('builds the node its own driver from the profile and the catalog', async () => {
    const node = await isolatedNode();
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: path.join(node.nodeRoot, 'etc/stitchdevkit/apps-profile.json'),
      stateRoot: node.stateRoot,
      capture: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'absent',
      deploymentId: 'primary',
      environment: 'production',
    };

    /*
     * A deployment the catalog does not know is already off this node, and every
     * step says so by doing nothing rather than by failing.
     */
    await driver.removeRoute(identity);
    await driver.stopProcesses(identity);
    await driver.removeUnits(identity);
    await driver.unregister(identity);
  });

  test('an absent declared systemd unit is already stopped', async () => {
    const node = await isolatedNode();
    const catalogFile = path.join(node.stateRoot, 'catalog.json');
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'retired-service',
      deploymentId: 'primary',
      environment: 'production',
    };
    await writeFile(
      catalogFile,
      `${JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity,
              runtimeRoot: '/srv/retired-service',
              targets: [
                {
                  id: 'api',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: [],
                  resourceBudget: { memoryMb: 128, cpuPercent: 25 },
                  kind: 'systemd',
                  unit: 'retired-service.service',
                  operator: {
                    app: 'retired-service',
                    process: 'api',
                    log: { kind: 'journal' },
                  },
                },
              ],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-08-27T00:00:00.000Z',
            },
          ],
        }),
      )}\n`,
    );
    const commands: string[] = [];
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: path.join(node.nodeRoot, 'etc/stitchdevkit/apps-profile.json'),
      stateRoot: node.stateRoot,
      catalogFile,
      capture: async ({ command, args }) => {
        commands.push([command, ...args].join(' '));
        return command === 'systemctl' && args[0] === 'show'
          ? { exitCode: 0, stdout: 'not-found\n', stderr: '' }
          : { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    await driver.stopProcesses(identity);

    expect(commands).toEqual([
      'systemctl show retired-service.service --property=LoadState --value',
    ]);
  });
});
