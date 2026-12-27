import path from 'node:path';
import { DEFAULT_SYSTEMD_START_LIMIT } from '../contract/systemd-policy.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import { assertValidPosixIdentitySyntax } from '../dev-stand/render.ts';
import {
  type ServiceEnvironmentFile,
  serviceEnvironmentFile,
} from '../supervisor/service-environment-file.ts';
import { renderServiceConfinement } from '../supervisor/systemd-service-confinement.ts';
import {
  renderRestartDirectives,
  renderServiceStartDirectives,
} from '../supervisor/systemd-unit-lifecycle.ts';
import {
  assertSingleLine,
  encodeArgv,
  encodeEnvironment,
  encodeScalar,
  encodeSystemdAbsolutePath,
} from '../supervisor/systemd-unit-values.ts';
import {
  assertQuickRunBootPolicy,
  assertQuickRunEnvironment,
  assertQuickRunName,
  assertQuickRunProject,
  assertQuickRunReadinessUrl,
  assertQuickRunStopTimeoutMs,
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  DEFAULT_QUICK_RUN_RESTART_SEC,
  DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  quickRunUnitName,
} from './contract.ts';
import { ownedByQuickRun } from './ownership.ts';

/** Pure inputs required to render one quick-run systemd `.service` unit. */
interface RenderQuickRunUnitInput {
  name: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  cwd: string;
  declaredExecutable: string;
  resolvedExecutable: string;
  args: readonly string[];
  user: string;
  group: string;
  env: Readonly<Record<string, string>>;
  envFile: string | null;
  /** The folder for the values that must win over `envFile` (`quickRunEnvironmentPlace`). */
  environmentPlace: string;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
}

/** Deterministic rendered quick-run systemd `.service` unit and its hashes. */
interface RenderedQuickRunUnit {
  name: string;
  unit: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  /** The named values in a file of their own; `null` when no project file could win over them. */
  environmentFile: ServiceEnvironmentFile | null;
  contents: string;
  bodyDigest: string;
  contentSha256: string;
}

function assertAbsolutePosixPath(value: string, label: string): string {
  if (
    value.length === 0 ||
    !value.startsWith('/') ||
    /[\0\r\n]/.test(value) ||
    value.endsWith('\\')
  ) {
    throw new QuickRunRefusal(
      'quick-run-cwd-invalid',
      `${label} must be a single-line absolute POSIX path: ${value}`,
    );
  }
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

/** The folder of one process below the state of the node. */
export const quickRunEnvironmentPlace = (stateRoot: string, unit: string): string =>
  path.posix.join(stateRoot, 'quick-run-environment', unit.replace(/\.service$/u, ''));

function buildQuickRunPathEnvironment(resolvedExecutable: string, cwd: string): string {
  const entries = [
    path.posix.dirname(resolvedExecutable),
    path.posix.join(cwd, 'node_modules', '.bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return [...new Set(entries)].join(':');
}

/** Render a standalone quick-run systemd `.service` unit purely without host I/O. */
export function renderQuickRunUnit(input: RenderQuickRunUnitInput): RenderedQuickRunUnit {
  const name = assertQuickRunName(input.name);
  const project =
    input.project !== undefined ? assertQuickRunProject(input.project) : undefined;
  const environment =
    input.environment !== undefined
      ? assertQuickRunEnvironment(input.environment)
      : undefined;
  const stampedEnvironment =
    environment !== undefined && environment !== DEFAULT_QUICK_RUN_ENVIRONMENT
      ? environment
      : undefined;
  const boot =
    input.boot !== undefined ? assertQuickRunBootPolicy(input.boot) : undefined;
  const stampedBoot = boot === 'manual' ? boot : undefined;
  const readinessUrl =
    input.readinessUrl !== undefined
      ? assertQuickRunReadinessUrl(input.readinessUrl)
      : undefined;
  const unit = quickRunUnitName(name);
  const cwd = assertAbsolutePosixPath(input.cwd, 'cwd');
  const resolvedExecutable = assertAbsolutePosixPath(
    input.resolvedExecutable,
    'resolved executable',
  );
  const envFile =
    input.envFile === null ? null : assertAbsolutePosixPath(input.envFile, 'envFile');
  const user = assertValidPosixIdentitySyntax(input.user, 'user');
  const group = assertValidPosixIdentitySyntax(input.group, 'group');
  const stopTimeoutMs = assertQuickRunStopTimeoutMs(
    input.stopTimeoutMs ?? DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  );

  const argv = [resolvedExecutable, ...input.args];
  for (const token of argv) assertSingleLine(token, 'ExecStart argument');

  const mergedEnv: Record<string, string> = { ...input.env };
  if (input.port !== null && mergedEnv.PORT === undefined) {
    mergedEnv.PORT = String(input.port);
  }
  const extraEnv = Object.entries(mergedEnv).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  /* A file of the project wins over `Environment=` in systemd, so beside one the values go into a file too. */
  const environmentFile =
    envFile === null
      ? null
      : serviceEnvironmentFile(input.environmentPlace, Object.fromEntries(extraEnv));
  const pathEnv = buildQuickRunPathEnvironment(resolvedExecutable, cwd);

  const linesWithoutOwnership: string[] = [
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit process ${name}`, 'Description')}`,
    'After=network-online.target',
    'Wants=network-online.target',
    `StartLimitIntervalSec=${DEFAULT_SYSTEMD_START_LIMIT.intervalMs}ms`,
    `StartLimitBurst=${DEFAULT_SYSTEMD_START_LIMIT.burst}`,
    '',
    '[Service]',
    ...renderServiceStartDirectives(undefined, 'main-process'),
    `User=${user}`,
    `Group=${group}`,
    `WorkingDirectory=${encodeSystemdAbsolutePath(cwd, 'WorkingDirectory')}`,
    ...(envFile !== null
      ? [`EnvironmentFile=${encodeSystemdAbsolutePath(envFile, 'EnvironmentFile')}`]
      : []),
    ...(environmentFile !== null
      ? [
          `EnvironmentFile=${encodeSystemdAbsolutePath(environmentFile.path, 'EnvironmentFile')}`,
        ]
      : []),
    `Environment=${encodeEnvironment('PATH', pathEnv)}`,
    ...(environmentFile === null ? extraEnv : []).map(
      ([key, value]) => `Environment=${encodeEnvironment(key, value)}`,
    ),
    `ExecStart=${argv.map(encodeArgv).join(' ')}`,
    ...renderRestartDirectives({
      condition: input.restart,
      delayMs: DEFAULT_QUICK_RUN_RESTART_SEC * 1_000,
    }),
    ...renderServiceConfinement({
      policy: undefined,
      afterKill: [
        'KillMode=control-group',
        'OOMPolicy=stop',
        `TimeoutStopSec=${stopTimeoutMs}ms`,
      ],
      memoryMb: input.memoryMb,
      cpuPercent: input.cpuPercent,
      stateRoot: cwd,
      directories: [],
      log: 'journal',
    }),
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ];

  const { contents, bodyDigest, contentSha256 } = ownedByQuickRun(linesWithoutOwnership, {
    name,
    ...(project !== undefined ? { project } : {}),
    ...(stampedEnvironment !== undefined ? { environment: stampedEnvironment } : {}),
    ...(stampedBoot !== undefined ? { boot: stampedBoot } : {}),
    ...(readinessUrl !== undefined ? { readinessUrl } : {}),
    cwd,
    executable: input.declaredExecutable,
    args: input.args,
    env: mergedEnv,
    envFile,
    port: input.port,
    memoryMb: input.memoryMb,
    cpuPercent: input.cpuPercent,
    restart: input.restart,
    stopTimeoutMs,
  });

  return {
    name,
    unit,
    cwd,
    executable: resolvedExecutable,
    args: [...input.args],
    environmentFile,
    contents,
    bodyDigest,
    contentSha256,
  };
}
