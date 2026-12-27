import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunApi, defineApp } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { ReleaseRefusal } from '../src/contract/release-refusal.ts';
import {
  evaluateLaunchDiff,
  parseLaunchDiffArgs,
  runLaunchDiffCommand,
} from '../src/launch-diff/command.ts';
import {
  LAUNCH_DIFF_EXIT_CODES,
  LAUNCH_DIFF_REPORT_SCHEMA,
  type LaunchDefinition,
  LaunchDefinitionSchema,
  LaunchDiffReportSchema,
} from '../src/launch-diff/contract.ts';
import { extractDesiredLaunchDefinitions } from '../src/launch-diff/desired.ts';
import { diffLaunchDefinitions } from '../src/launch-diff/diff.ts';
import { formatLaunchDiffReport } from '../src/launch-diff/format.ts';
import {
  normalizeLegacyProcessLaunch,
  parseLegacyDurationMs,
  parseLegacyMemoryBytes,
  parseLegacyProcessDump,
} from '../src/launch-diff/legacy-dump.ts';
import { readLiveSystemdLaunchUnits } from '../src/launch-diff/read-live.ts';
import { parseSystemdLaunchDefinition } from '../src/launch-diff/systemd-parse.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { LAUNCH_DIFF_USAGE } from '../src/release/command-usages.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseDeployConfigOf } from '../src/release/project-declaration.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();

const BASE_SYSTEMD_RUNTIME: {
  readonly runtimeRoot: string;
  readonly environmentFile: string;
  readonly launcher: string;
  readonly user: string;
  readonly group: string;
} = {
  runtimeRoot: '/srv/shop',
  environmentFile: '/srv/shop/state/app.env',
  launcher: '/usr/local/bin/bun',
  user: 'appuser',
  group: 'appuser',
};

const BASE_PROJECT = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  githubWorkflow: 'deploy.yml',
  repositoryRoot: '/srv/shop/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
};

const BASE_SCRIPTS = {
  check: 'check',
  test: 'test',
};

function makeShopRelease(overrides?: {
  apiStopTimeoutMs?: number;
  apiMemoryMb?: number;
  apiEnvironment?: Record<string, string>;
  webArgs?: string[];
  webStandalone?: boolean;
  environmentFile?: string;
}) {
  return boundManagedApplicationRelease({
    application: {
      id: 'shop',
      scripts: BASE_SCRIPTS,
      runtime: {
        ...BASE_SYSTEMD_RUNTIME,
        ...(overrides?.environmentFile
          ? { environmentFile: overrides.environmentFile }
          : {}),
      },
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      roles: [
        bunApiRole({
          id: 'api',
          dir: 'apps/api',
          portEnvironmentName: 'PORT',
          unit: 'shop-api.service',
          interpreter: '/usr/local/bin/bun',
          resourceBudget: {
            memoryMb: overrides?.apiMemoryMb ?? 512,
            cpuPercent: 150,
          },
          stopTimeoutMs: overrides?.apiStopTimeoutMs ?? 30_000,
          environment: overrides?.apiEnvironment ?? { NODE_ENV: 'production' },
          statePathsEnv: { DATA_DIR: '/var/lib/shop/api-data' },
        }),
        nextAppRole({
          id: 'web',
          dir: 'apps/web',
          portEnvironmentName: 'PORT',
          unit: 'shop-web.service',
          interpreter: '/usr/local/bin/bun',
          launcherArgs: ['--bun'],
          ...(overrides?.webStandalone ? { standalone: true } : {}),
          ...(overrides?.webArgs ? { args: overrides.webArgs } : {}),
          resourceBudget: { memoryMb: 1024, cpuPercent: 200 },
          stopTimeoutMs: 15_000,
          environment: { NODE_ENV: 'production' },
        }),
      ],
    },
    project: {
      ...BASE_PROJECT,
      deployment: { deploymentId: 'primary', environment: 'production' },
    },
  });
}

function renderShowOutputForUnit(input: {
  unit: string;
  stopTimeoutMs: number;
  memoryMb: number;
  restart?: string;
  restartSec?: string;
  restartSteps?: number;
  restartMaxDelaySec?: string;
  startLimitIntervalSec?: string;
  startLimitBurst?: number;
  logNamespace?: string;
  standardOutput?: string;
  standardError?: string;
  workingDirectory?: string;
  loadState?: string;
}): string {
  return [
    `Id=${input.unit}`,
    `LoadState=${input.loadState ?? 'loaded'}`,
    `FragmentPath=/etc/systemd/system/${input.unit}`,
    `WorkingDirectory=${input.workingDirectory ?? '/srv/shop/releases/aaaa'}`,
    `TimeoutStopUSec=${input.stopTimeoutMs}ms`,
    `MemoryMax=${input.memoryMb * 1_048_576}`,
    `Restart=${input.restart ?? 'on-failure'}`,
    `RestartUSec=${input.restartSec ?? '5s'}`,
    `RestartSteps=${input.restartSteps ?? 5}`,
    `RestartMaxDelayUSec=${input.restartMaxDelaySec ?? '1min'}`,
    `StartLimitIntervalUSec=${input.startLimitIntervalSec ?? '10s'}`,
    `StartLimitBurst=${input.startLimitBurst ?? 5}`,
    `StandardOutput=${input.standardOutput ?? 'journal'}`,
    `StandardError=${input.standardError ?? 'journal'}`,
    `LogNamespace=${input.logNamespace ?? ''}`,
    'Environment=',
  ].join('\n');
}

function sampleDefinition(overrides: Partial<LaunchDefinition> = {}): LaunchDefinition {
  return LaunchDefinitionSchema.parse({
    processName: 'shop-api',
    unit: 'shop-api.service',
    source: 'systemd',
    executable: '/usr/local/bin/bun',
    args: ['apps/api/dist/index.js'],
    cwd: 'apps/api',
    stopTimeoutMs: 30_000,
    maxMemoryBytes: 512 * 1_048_576,
    restartPolicy: {
      restart: 'on-failure',
      restartDelayMs: 5_000,
      restartSteps: 5,
      restartMaxDelayMs: 60_000,
      startLimitIntervalMs: 10_000,
      startLimitBurst: 5,
    },
    logs: {
      mode: 'file',
      out: 'logs/api.log',
      error: 'logs/api.log',
      combined: 'logs/api.log',
      namespace: null,
    },
    staticEnvironment: { NODE_ENV: 'production' },
    environmentFile: '/srv/shop/state/app.env',
    ...overrides,
  });
}

describe('launch-diff: systemd parsing, desired extraction and field comparison', () => {
  test('unchanged: rendered systemd units from an older release SHA match desired declaration with exit 0', () => {
    const release = makeShopRelease();
    const oldSha = 'a'.repeat(40);
    const renderedUnits = createRevisionBoundSystemdUnits({
      project: release.project,
      releaseSha: oldSha,
      issuedPorts: { 'api:PORT': '4001', 'web:PORT': '3001' },
    });
    expect(renderedUnits).toHaveLength(2);

    const liveDefinitions = renderedUnits.map((unit) => {
      const target = release.project.runtimeManifest?.targets.find(
        (candidate) => candidate.kind === 'systemd' && candidate.unit === unit.unit,
      );
      if (target?.kind !== 'systemd') throw new Error(`missing target for ${unit.unit}`);
      const showStdout = renderShowOutputForUnit({
        unit: unit.unit,
        stopTimeoutMs: unit.stopTimeoutMs,
        memoryMb: target.resourceBudget.memoryMb,
        logNamespace: unit.logNamespace ?? '',
        workingDirectory: path.posix.join('/srv/shop/releases', oldSha, unit.cwd),
      });
      const parsed = parseSystemdLaunchDefinition({
        processName: unit.processName,
        unit: unit.unit,
        showStdout,
        unitText: unit.contents,
        pathContext: { runtimeRoot: '/srv/shop', stateRoot: '/srv/shop/state' },
      });
      expect(parsed.status).toBe('found');
      if (parsed.status !== 'found') throw new Error('expected parsed systemd launch');
      return parsed.definition;
    });

    const { definitions: desired, nodeManagedEnvNames } = extractDesiredLaunchDefinitions(
      release.project,
    );
    const evaluated = diffLaunchDefinitions(liveDefinitions, desired, {
      nodeManagedEnvNames,
    });
    expect(evaluated.outcome).toBe('unchanged');
    expect(evaluated.exitCode).toBe(LAUNCH_DIFF_EXIT_CODES.unchanged);
    expect(evaluated.processes.every((entry) => entry.outcome === 'unchanged')).toBe(
      true,
    );
    expect(evaluated.processes.every((entry) => entry.diffs.length === 0)).toBe(true);
  });

  test('changed: every individual launch field change is detected with exact now -> after and exit 2', () => {
    const base = sampleDefinition();
    const cases: Array<{
      readonly label: string;
      readonly mutate: (def: LaunchDefinition) => LaunchDefinition;
      readonly expectedField: string;
    }> = [
      {
        label: 'executable',
        mutate: (def) => ({ ...def, executable: '/usr/bin/node' }),
        expectedField: 'executable',
      },
      {
        label: 'args',
        mutate: (def) => ({
          ...def,
          args: ['--bun', 'apps/api/dist/index.js', '--fast'],
        }),
        expectedField: 'args',
      },
      {
        label: 'cwd',
        mutate: (def) => ({ ...def, cwd: 'packages/api' }),
        expectedField: 'cwd',
      },
      {
        label: 'stopTimeoutMs',
        mutate: (def) => ({ ...def, stopTimeoutMs: 15_000 }),
        expectedField: 'stopTimeoutMs',
      },
      {
        label: 'maxMemoryBytes',
        mutate: (def) => ({ ...def, maxMemoryBytes: 1024 * 1_048_576 }),
        expectedField: 'maxMemoryBytes',
      },
      {
        label: 'restart condition',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, restart: 'always' },
        }),
        expectedField: 'restartPolicy.restart',
      },
      {
        label: 'restartDelayMs',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, restartDelayMs: 2_000 },
        }),
        expectedField: 'restartPolicy.restartDelayMs',
      },
      {
        label: 'restartSteps',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, restartSteps: 3 },
        }),
        expectedField: 'restartPolicy.restartSteps',
      },
      {
        label: 'restartMaxDelayMs',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, restartMaxDelayMs: 120_000 },
        }),
        expectedField: 'restartPolicy.restartMaxDelayMs',
      },
      {
        label: 'startLimitIntervalMs',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, startLimitIntervalMs: 60_000 },
        }),
        expectedField: 'restartPolicy.startLimitIntervalMs',
      },
      {
        label: 'startLimitBurst',
        mutate: (def) => ({
          ...def,
          restartPolicy: { ...def.restartPolicy, startLimitBurst: 10 },
        }),
        expectedField: 'restartPolicy.startLimitBurst',
      },
      {
        label: 'logs file path',
        mutate: (def) => ({
          ...def,
          logs: {
            mode: 'file',
            out: 'logs/api-v2.log',
            error: 'logs/api-v2.log',
            combined: 'logs/api-v2.log',
            namespace: null,
          },
        }),
        expectedField: 'logs.combined',
      },
      {
        label: 'logs mode file -> journal',
        mutate: (def) => ({
          ...def,
          logs: {
            mode: 'journal',
            out: null,
            error: null,
            combined: null,
            namespace: 'devkit-1234',
          },
        }),
        expectedField: 'logs.mode',
      },
      {
        label: 'staticEnvironment value',
        mutate: (def) => ({
          ...def,
          staticEnvironment: { NODE_ENV: 'staging' },
        }),
        expectedField: 'staticEnvironment.NODE_ENV',
      },
      {
        label: 'staticEnvironment added key',
        mutate: (def) => ({
          ...def,
          staticEnvironment: { NODE_ENV: 'production', LOG_FORMAT: 'json' },
        }),
        expectedField: 'staticEnvironment.LOG_FORMAT',
      },
      {
        label: 'environmentFile path',
        mutate: (def) => ({
          ...def,
          environmentFile: '/srv/shop/state/production.env',
        }),
        expectedField: 'environmentFile',
      },
    ];

    for (const entry of cases) {
      const desired: LaunchDefinition = {
        ...entry.mutate(base),
        source: 'declaration',
      };
      const evaluated = diffLaunchDefinitions([base], [desired]);
      expect(evaluated.outcome, entry.label).toBe('changed');
      expect(evaluated.exitCode, entry.label).toBe(LAUNCH_DIFF_EXIT_CODES.changed);
      expect(
        evaluated.processes[0]?.diffs.some((diff) => diff.field === entry.expectedField),
        `${entry.label} should report ${entry.expectedField}`,
      ).toBe(true);
    }
  });

  test('changed: added and removed processes are reported with exit 2', () => {
    const live = [
      sampleDefinition({ processName: 'shop-api', unit: 'shop-api.service' }),
      sampleDefinition({ processName: 'shop-legacy', unit: 'shop-legacy.service' }),
    ];
    const desired = [
      sampleDefinition({
        processName: 'shop-api',
        unit: 'shop-api.service',
        source: 'declaration',
      }),
      sampleDefinition({
        processName: 'shop-worker',
        unit: 'shop-worker.service',
        source: 'declaration',
      }),
    ];
    const evaluated = diffLaunchDefinitions(live, desired);
    expect(evaluated.outcome).toBe('changed');
    expect(evaluated.exitCode).toBe(2);
    expect(
      Object.fromEntries(
        evaluated.processes.map((entry) => [entry.processName, entry.outcome]),
      ),
    ).toEqual({
      'shop-api': 'unchanged',
      'shop-legacy': 'removed',
      'shop-worker': 'added',
    });
  });

  test('unknown: unreadable systemd LoadState or partial process failure returns exit 3, never 0 or 2', () => {
    const broken = parseSystemdLaunchDefinition({
      processName: 'shop-api',
      unit: 'shop-api.service',
      showStdout: renderShowOutputForUnit({
        unit: 'shop-api.service',
        stopTimeoutMs: 30_000,
        memoryMb: 512,
        loadState: 'error',
      }),
    });
    expect(broken.status).toBe('unknown');

    const absent = parseSystemdLaunchDefinition({
      processName: 'shop-api',
      unit: 'shop-api.service',
      showStdout: 'Id=shop-api.service\nLoadState=not-found\nFragmentPath=\n',
    });
    expect(absent.status).toBe('absent');

    const mixed = diffLaunchDefinitions(
      [sampleDefinition({ processName: 'shop-api' })],
      [
        sampleDefinition({ processName: 'shop-api', source: 'declaration' }),
        sampleDefinition({
          processName: 'shop-web',
          unit: 'shop-web.service',
          source: 'declaration',
        }),
      ],
      {
        unreadableProcesses: new Map([
          [
            'shop-web',
            {
              unit: 'shop-web.service',
              reason: 'systemctl show exited 1: permission denied',
            },
          ],
        ]),
      },
    );
    expect(mixed.outcome).toBe('unknown');
    expect(mixed.exitCode).toBe(LAUNCH_DIFF_EXIT_CODES.unknown);
    expect(mixed.exitCode).not.toBe(0);
    expect(mixed.exitCode).not.toBe(2);
  });
});

describe('launch-diff: legacy JSON snapshot semantic mapping', () => {
  test('parses legacy memory sizes and duration units accurately', () => {
    expect(parseLegacyMemoryBytes(1_073_741_824)).toBe(1_073_741_824);
    expect(parseLegacyMemoryBytes('1G')).toBe(1_073_741_824);
    expect(parseLegacyMemoryBytes('512M')).toBe(536_870_912);
    expect(parseLegacyMemoryBytes('256K')).toBe(262_144);
    expect(() => parseLegacyMemoryBytes('invalid')).toThrow();

    expect(parseLegacyDurationMs(60_000)).toBe(60_000);
    expect(parseLegacyDurationMs('60s')).toBe(60_000);
    expect(parseLegacyDurationMs('2m')).toBe(120_000);
    expect(() => parseLegacyDurationMs('bogus')).toThrow();
  });

  test('maps legacy kill_timeout, max_memory_restart, min_uptime/max_restarts, logs and argv semantically against systemd', () => {
    const release = makeShopRelease({
      apiStopTimeoutMs: 45_000,
      apiMemoryMb: 1024,
      webArgs: ['start'],
    });
    const { definitions: desired, nodeManagedEnvNames } = extractDesiredLaunchDefinitions(
      release.project,
    );

    const legacyDump = parseLegacyProcessDump({
      apps: [
        {
          name: 'shop-api',
          exec_interpreter: '/usr/local/bin/bun',
          script:
            '/srv/shop/releases/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/apps/api/dist/index.js',
          cwd: '/srv/shop/releases/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/apps/api',
          kill_timeout: 15_000,
          max_memory_restart: '512M',
          min_uptime: '60s',
          max_restarts: 10,
          exp_backoff_restart_delay: 100,
          out_file: 'state/logs/api-out.log',
          error_file: 'state/logs/api-error.log',
          env: {
            NODE_ENV: 'staging',
            DATA_DIR: '/var/lib/shop/api-data',
            PORT: '4001',
          },
        },
        {
          name: 'shop-web',
          exec_interpreter: '/usr/local/bin/bun',
          interpreter_args: ['--bun'],
          script:
            '/srv/shop/releases/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/apps/web/node_modules/.bin/next',
          args: ['start'],
          cwd: '/srv/shop/releases/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/apps/web',
          kill_timeout: 15_000,
          max_memory_restart: '1G',
          min_uptime: 10_000,
          max_restarts: 5,
          restart_delay: 5_000,
          out_file: 'state/logs/web-out.log',
          error_file: 'state/logs/web-error.log',
          env: {
            NODE_ENV: 'production',
            PORT: '3001',
          },
        },
      ],
    });

    const evaluated = diffLaunchDefinitions(legacyDump, desired, {
      nodeManagedEnvNames,
    });
    expect(evaluated.outcome).toBe('changed');
    expect(evaluated.exitCode).toBe(2);

    const api = evaluated.processes.find((entry) => entry.processName === 'shop-api');
    expect(api?.outcome).toBe('changed');
    const byField = new Map(api?.diffs.map((diff) => [diff.field, diff]));

    expect(byField.get('stopTimeoutMs')).toEqual({
      field: 'stopTimeoutMs',
      live: 15_000,
      desired: 45_000,
      semanticMapping: { legacyField: 'kill_timeout', systemdField: 'TimeoutStopSec' },
    });
    expect(byField.get('maxMemoryBytes')).toEqual({
      field: 'maxMemoryBytes',
      live: 536_870_912,
      desired: 1_073_741_824,
      semanticMapping: {
        legacyField: 'max_memory_restart',
        systemdField: 'MemoryMax',
      },
    });
    expect(byField.get('restartPolicy.startLimitIntervalMs')?.semanticMapping).toEqual({
      legacyField: 'min_uptime',
      systemdField: 'StartLimitIntervalSec',
    });
    expect(byField.get('restartPolicy.startLimitBurst')?.semanticMapping).toEqual({
      legacyField: 'max_restarts',
      systemdField: 'StartLimitBurst',
    });
    expect(byField.get('staticEnvironment.NODE_ENV')).toEqual({
      field: 'staticEnvironment.NODE_ENV',
      live: 'staging',
      desired: 'production',
      semanticMapping: {
        legacyField: 'env.NODE_ENV',
        systemdField: 'Environment=NODE_ENV',
      },
    });
    /* Node-managed PORT is excluded from static environment diffs. */
    expect(byField.has('staticEnvironment.PORT')).toBe(false);

    /* web matches on executable, args, cwd, stopTimeoutMs, maxMemoryBytes, NODE_ENV; restart condition and logs transition to managed systemd policy. */
    const web = evaluated.processes.find((entry) => entry.processName === 'shop-web');
    expect(web?.diffs.map((diff) => diff.field)).toEqual([
      'restartPolicy.restart',
      'logs.mode',
      'logs.namespace',
      'logs.out',
      'logs.error',
    ]);
  });

  test('matching legacy snapshot against file-logged declaration reports unchanged (exit 0)', () => {
    const legacy = normalizeLegacyProcessLaunch({
      name: 'shop-api',
      exec_interpreter: '/usr/local/bin/bun',
      script: 'apps/api/dist/index.js',
      cwd: 'apps/api',
      kill_timeout: 30_000,
      max_memory_restart: '512M',
      min_uptime: 10_000,
      max_restarts: 5,
      restart_delay: 5_000,
      out_file: 'state/logs/api.log',
      error_file: 'state/logs/api.log',
      env: { NODE_ENV: 'production' },
    });
    const desired = sampleDefinition({
      source: 'declaration',
      restartPolicy: {
        restart: 'always',
        restartDelayMs: 5_000,
        restartSteps: 5,
        restartMaxDelayMs: 60_000,
        startLimitIntervalMs: 10_000,
        startLimitBurst: 5,
      },
    });
    const evaluated = diffLaunchDefinitions([legacy], [desired]);
    expect(evaluated.outcome).toBe('unchanged');
    expect(evaluated.exitCode).toBe(0);
  });
});

describe('launch-diff: secret safety, CLI integration and read-only SSH transport', () => {
  test('never reads or prints secrets stored in EnvironmentFile in text or --json output', async () => {
    const root = await tempRoot('launch-diff-secrets-');
    const envFile = path.join(root, 'secret.env');
    const canarySecret = 'CANARY_SECRET_VALUE_9948172635';
    await writeFile(envFile, `API_SECRET=${canarySecret}\nAPI_TOKEN=${canarySecret}\n`);
    await chmod(envFile, 0o600);

    const release = makeShopRelease({ environmentFile: envFile });
    const oldSha = 'c'.repeat(40);
    const renderedUnits = createRevisionBoundSystemdUnits({
      project: release.project,
      releaseSha: oldSha,
      issuedPorts: { 'api:PORT': '4001', 'web:PORT': '3001' },
    });

    const config = releaseDeployConfigOf({ managedApplicationRelease: release }, root);

    const readLiveUnits = async () => ({
      definitions: renderedUnits.map((unit) => {
        const target = release.project.runtimeManifest?.targets.find(
          (candidate) => candidate.kind === 'systemd' && candidate.unit === unit.unit,
        );
        if (target?.kind !== 'systemd') throw new Error('missing target');
        const parsed = parseSystemdLaunchDefinition({
          processName: unit.processName,
          unit: unit.unit,
          showStdout: renderShowOutputForUnit({
            unit: unit.unit,
            stopTimeoutMs: unit.stopTimeoutMs,
            memoryMb: target.resourceBudget.memoryMb,
            logNamespace: unit.logNamespace ?? '',
            workingDirectory: path.posix.join('/srv/shop/releases', oldSha, unit.cwd),
          }),
          unitText: unit.contents,
          pathContext: { runtimeRoot: '/srv/shop', stateRoot: '/srv/shop/state' },
        });
        if (parsed.status !== 'found') throw new Error('expected parsed');
        return parsed.definition;
      }),
      unreadable: new Map(),
    });

    const textOut: string[] = [];
    const textCode = await runLaunchDiffCommand({
      config,
      args: ['--local'],
      write: (line) => textOut.push(line),
      node: {},
      readLiveUnits,
    });
    expect(textCode).toBe(0);
    expect(textOut.join('\n')).not.toContain(canarySecret);
    expect(textOut.join('\n')).not.toContain('API_SECRET');

    const jsonOut: string[] = [];
    const jsonCode = await runLaunchDiffCommand({
      config,
      args: ['--local', '--json'],
      write: (line) => jsonOut.push(line),
      node: {},
      readLiveUnits,
    });
    expect(jsonCode).toBe(0);
    const rawJson = jsonOut.join('\n');
    expect(rawJson).not.toContain(canarySecret);
    expect(rawJson).not.toContain('API_SECRET');
    const parsedReport = LaunchDiffReportSchema.parse(JSON.parse(rawJson));
    expect(parsedReport.schema).toBe(LAUNCH_DIFF_REPORT_SCHEMA);
    expect(parsedReport.outcome).toBe('unchanged');
  });

  test('CLI integration through runReleaseProjectCommand supports --legacy-dump, --json, --help, and unreachable -> exit 3', async () => {
    const root = await tempRoot('launch-diff-cli-');
    const dumpPath = path.join(root, 'legacy-dump.json');
    await writeFile(
      dumpPath,
      JSON.stringify([
        {
          name: 'shop-api',
          exec_interpreter: '/usr/local/bin/bun',
          script: 'apps/api/dist/index.js',
          cwd: 'apps/api',
          kill_timeout: 5_000,
          max_memory_restart: '256M',
          env: { NODE_ENV: 'production', DATA_DIR: '/var/lib/shop/api-data' },
        },
        {
          name: 'shop-web',
          exec_interpreter: '/usr/local/bin/bun',
          interpreter_args: ['--bun'],
          script: 'apps/web/node_modules/.bin/next',
          args: ['start'],
          cwd: 'apps/web',
          kill_timeout: 15_000,
          max_memory_restart: '1G',
          env: { NODE_ENV: 'production' },
        },
      ]),
    );

    const release = makeShopRelease();
    const savedExitCode = process.exitCode;
    try {
      /* --help prints usage and exits 0. */
      const helpOut: string[] = [];
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: release },
        projectRoot: root,
        args: ['launch-diff', '--help'],
        write: (line) => helpOut.push(line),
      });
      expect(process.exitCode).toBe(0);
      expect(helpOut.join('\n')).toContain('Usage: devkit release launch-diff');

      /* --legacy-dump --json detects changes and exits 2. */
      const changedOut: string[] = [];
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: release },
        projectRoot: root,
        args: ['launch-diff', '--legacy-dump', dumpPath, '--json'],
        write: (line) => changedOut.push(line),
      });
      expect(process.exitCode).toBe(2);
      const report = LaunchDiffReportSchema.parse(JSON.parse(changedOut.join('\n')));
      expect(report.outcome).toBe('changed');
      expect(report.exitCode).toBe(2);
      expect(formatLaunchDiffReport(report)).toContain(
        'legacy kill_timeout <-> TimeoutStopSec',
      );

      /* Unreachable remote node (binding present, askNode fails) -> unknown, exit 3. */
      const fakeEtc = path.join(root, 'fake-root');
      const bindingFile = path.join(
        fakeEtc,
        'etc/stitchdevkit/deployments/shop/production.json',
      );
      await mkdir(path.dirname(bindingFile), { recursive: true });
      await writeFile(
        bindingFile,
        JSON.stringify({
          schema: 'deployment-binding/v1',
          project: 'shop',
          environment: 'production',
          node: 'unreachable.example.invalid',
        }),
      );

      const unknownOut: string[] = [];
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: release },
        projectRoot: root,
        args: ['launch-diff', '--json'],
        write: (line) => unknownOut.push(line),
        node: {
          targetRoot: fakeEtc,
          askNode: async () => {
            throw new ReleaseRefusal(
              'node-unanswered',
              'unreachable.example.invalid connection refused',
            );
          },
        },
      });
      expect(process.exitCode).toBe(3);
      const unknownReport = LaunchDiffReportSchema.parse(
        JSON.parse(unknownOut.join('\n')),
      );
      expect(unknownReport.outcome).toBe('unknown');
      expect(unknownReport.exitCode).toBe(3);
      expect(unknownReport.reason).toContain('unreachable.example.invalid');

      /* Missing legacy dump file -> unknown, exit 3. */
      const missingOut: string[] = [];
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: release },
        projectRoot: root,
        args: ['launch-diff', '--legacy-dump', path.join(root, 'absent.json'), '--json'],
        write: (line) => missingOut.push(line),
      });
      expect(process.exitCode).toBe(3);
      const missingReport = LaunchDiffReportSchema.parse(
        JSON.parse(missingOut.join('\n')),
      );
      expect(missingReport.outcome).toBe('unknown');
      expect(missingReport.exitCode).toBe(3);
    } finally {
      process.exitCode = savedExitCode ?? 0;
    }
  });

  test('parseLaunchDiffArgs rejects unknown flags and missing --legacy-dump value', () => {
    expect(parseLaunchDiffArgs(['--json', '--local'])).toEqual({
      json: true,
      help: false,
      local: true,
      legacyDumpPath: undefined,
    });
    expect(parseLaunchDiffArgs(['--legacy-dump=dump.json']).legacyDumpPath).toBe(
      'dump.json',
    );
    expect(() => parseLaunchDiffArgs(['--legacy-dump'])).toThrow(/requires a path/);
    expect(() => parseLaunchDiffArgs(['--bogus'])).toThrow(/unknown launch-diff option/);
    expect(LAUNCH_DIFF_USAGE).toContain('Exit codes:');
  });

  test('readLiveSystemdLaunchUnits uses targetSsh with strictly read-only systemctl commands over SSH', async () => {
    const invocations: Array<{ command: string; args: string[] }> = [];
    const result = await readLiveSystemdLaunchUnits({
      units: [{ processName: 'shop-api', unit: 'shop-api.service' }],
      node: { mode: 'ssh', sshHost: 'node.example.invalid', sshAgent: 'none' },
      cwd: '/',
      capture: async (request) => {
        invocations.push({ command: request.command, args: [...request.args] });
        const remoteCmd = request.args.at(-1) ?? '';
        if (remoteCmd.includes("'show'")) {
          return {
            exitCode: 0,
            stdout: renderShowOutputForUnit({
              unit: 'shop-api.service',
              stopTimeoutMs: 30_000,
              memoryMb: 512,
              standardOutput: 'append:/srv/shop/state/logs/api.log',
              standardError: 'append:/srv/shop/state/logs/api.log',
            }),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: [
            '[Unit]',
            'StartLimitIntervalSec=10000ms',
            'StartLimitBurst=5',
            '[Service]',
            'WorkingDirectory=/srv/shop/releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/apps/api',
            'ExecStart="/usr/local/bin/bun" "/srv/shop/releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/apps/api/dist/index.js"',
            'Environment="NODE_ENV=production"',
            'EnvironmentFile=/srv/shop/state/app.env',
            'StandardOutput=append:/srv/shop/state/logs/api.log',
            'StandardError=append:/srv/shop/state/logs/api.log',
          ].join('\n'),
          stderr: '',
        };
      },
    });

    expect(result.unreadable.size).toBe(0);
    expect(result.definitions).toHaveLength(1);
    expect(invocations).toHaveLength(2);
    for (const call of invocations) {
      expect(call.args).toContain('ForwardAgent=no');
      expect(call.args).toContain('ClearAllForwardings=yes');
      expect(call.args).toContain('IdentityAgent=none');
      expect(call.args).toContain('BatchMode=yes');
      const remote = call.args.at(-1) ?? '';
      expect(remote).toMatch(
        /^'env' 'LC_ALL=C' 'TZ=UTC' 'systemctl' '(show|cat)' '--no-pager' /u,
      );
    }
    expect(result.definitions[0]?.executable).toBe('/usr/local/bin/bun');
    expect(result.definitions[0]?.args).toEqual(['apps/api/dist/index.js']);
    expect(result.definitions[0]?.cwd).toBe('apps/api');
    expect(result.definitions[0]?.staticEnvironment).toEqual({ NODE_ENV: 'production' });
  });

  test('evaluateLaunchDiff fails closed as unknown when systemctl fails on local node', async () => {
    const release = makeShopRelease();
    const report = await evaluateLaunchDiff({
      project: release.project,
      projectRoot: '/',
      local: true,
      readLiveUnits: async (input) =>
        readLiveSystemdLaunchUnits({
          ...input,
          capture: async () => ({
            exitCode: 1,
            stdout: '',
            stderr: 'Failed to connect to bus',
          }),
        }),
    });
    expect(report.outcome).toBe('unknown');
    expect(report.exitCode).toBe(3);
    expect(report.processes.every((entry) => entry.outcome === 'unknown')).toBe(true);
  });

  test('defineApp bunApi with node-managed bun launcher matches live managed bun runtime and flags non-managed launchers or args drift', async () => {
    const projectRoot = await tempRoot('devkit-launch-diff-managed-bun-');
    await mkdir(path.join(projectRoot, 'packages/backend'), { recursive: true });
    await writeFile(
      path.join(projectRoot, 'package.json'),
      JSON.stringify({
        name: 'workspace-api',
        workspaces: ['packages/*'],
        scripts: { check: 'true', test: 'true', build: 'true' },
      }),
    );
    await writeFile(
      path.join(projectRoot, 'packages/backend/package.json'),
      JSON.stringify({
        name: '@workspace/backend',
        scripts: { check: 'true', test: 'true', build: 'true' },
      }),
    );

    const app = defineApp({
      id: 'workspace-api',
      roles: {
        backend: bunApi({ dir: 'packages/backend', health: '/health' }),
      },
      env: { plain: { NODE_ENV: 'production' } },
      runtime: { user: 'root' },
    });
    const expanded = await expandApp(app, projectRoot);
    const desiredExtraction = extractDesiredLaunchDefinitions(expanded.project, {
      environmentFile: '/etc/workspace-api/production.env',
    });
    const desiredBackend = desiredExtraction.definitions[0];
    if (!desiredBackend?.unit) {
      throw new Error('Expected desired backend systemd definition');
    }
    expect(desiredBackend.executable).toBe('bun');
    expect(desiredBackend.args).toEqual(['packages/backend/dist/index.js']);
    expect(desiredBackend.cwd).toBe('packages/backend');
    expect(
      desiredExtraction.nodeManagedLauncherProcesses.has(desiredBackend.processName),
    ).toBe(true);

    const releaseSha = 'f'.repeat(40);
    const runtimeRoot = '/srv/workspace-api';
    const releaseRoot = `${runtimeRoot}/releases/${releaseSha}`;
    const parseUnit = (execStart: string) =>
      parseSystemdLaunchDefinition({
        processName: desiredBackend.processName,
        unit: desiredBackend.unit ?? 'workspace-api-backend.service',
        showStdout: renderShowOutputForUnit({
          unit: desiredBackend.unit ?? 'workspace-api-backend.service',
          stopTimeoutMs: desiredBackend.stopTimeoutMs ?? 30_000,
          memoryMb: Math.round(
            (desiredBackend.maxMemoryBytes ?? 512 * 1_048_576) / 1_048_576,
          ),
          restart: desiredBackend.restartPolicy.restart ?? 'on-failure',
          restartSec: '5s',
          restartSteps: desiredBackend.restartPolicy.restartSteps ?? 5,
          restartMaxDelaySec: '1min',
          startLimitIntervalSec: '10s',
          startLimitBurst: desiredBackend.restartPolicy.startLimitBurst ?? 5,
          logNamespace: desiredBackend.logs.namespace ?? undefined,
          workingDirectory: `${releaseRoot}/packages/backend`,
        }),
        unitText: [
          '[Unit]',
          'StartLimitIntervalSec=10s',
          'StartLimitBurst=5',
          '[Service]',
          `WorkingDirectory=${releaseRoot}/packages/backend`,
          'EnvironmentFile=/etc/workspace-api/production.env',
          'Environment="NODE_ENV=production"',
          'Environment="PORT=3075"',
          `ExecStart=${execStart}`,
        ].join('\n'),
        pathContext: { runtimeRoot, stateRoot: `${runtimeRoot}/state` },
      });

    /* Positive control: live unit running node-managed Bun matches unchanged (exit 0). */
    const liveManaged = parseUnit(
      `"/var/lib/stitchdevkit/apps/runtimes/bun-1.4.5-f05d28a3862f/bun" "${releaseRoot}/packages/backend/dist/index.js"`,
    );
    expect(liveManaged.status).toBe('found');
    if (liveManaged.status !== 'found') throw new Error('expected found');
    const unchanged = diffLaunchDefinitions([liveManaged.definition], [desiredBackend], {
      nodeManagedEnvNames: desiredExtraction.nodeManagedEnvNames,
      nodeManagedLauncherProcesses: desiredExtraction.nodeManagedLauncherProcesses,
    });
    expect(unchanged.processes[0]?.diffs).toEqual([]);
    expect(unchanged.outcome).toBe('unchanged');
    expect(unchanged.exitCode).toBe(0);

    /* Negative control 1: non-managed executable (/usr/local/bin/bun or /usr/bin/node) reports executable drift. */
    for (const nonManaged of ['/usr/local/bin/bun', '/usr/bin/node']) {
      const liveForeign = parseUnit(
        `"${nonManaged}" "${releaseRoot}/packages/backend/dist/index.js"`,
      );
      expect(liveForeign.status).toBe('found');
      if (liveForeign.status !== 'found') throw new Error('expected found');
      const foreignDiff = diffLaunchDefinitions(
        [liveForeign.definition],
        [desiredBackend],
        {
          nodeManagedEnvNames: desiredExtraction.nodeManagedEnvNames,
          nodeManagedLauncherProcesses: desiredExtraction.nodeManagedLauncherProcesses,
        },
      );
      expect(foreignDiff.outcome).toBe('changed');
      expect(foreignDiff.exitCode).toBe(2);
      expect(foreignDiff.processes[0]?.diffs.map((entry) => entry.field)).toEqual([
        'executable',
      ]);
    }

    /* Negative control 2: managed Bun with different args still reports args drift. */
    const liveWrongArgs = parseUnit(
      `"/var/lib/stitchdevkit/apps/runtimes/bun-1.4.5-f05d28a3862f/bun" "--smol" "${releaseRoot}/packages/backend/dist/index.js"`,
    );
    expect(liveWrongArgs.status).toBe('found');
    if (liveWrongArgs.status !== 'found') throw new Error('expected found');
    const argsDiff = diffLaunchDefinitions([liveWrongArgs.definition], [desiredBackend], {
      nodeManagedEnvNames: desiredExtraction.nodeManagedEnvNames,
      nodeManagedLauncherProcesses: desiredExtraction.nodeManagedLauncherProcesses,
    });
    expect(argsDiff.outcome).toBe('changed');
    expect(argsDiff.exitCode).toBe(2);
    expect(argsDiff.processes[0]?.diffs.map((entry) => entry.field)).toEqual(['args']);
  });
});
