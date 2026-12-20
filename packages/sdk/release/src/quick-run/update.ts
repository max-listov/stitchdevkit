import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../dev-stand/host-driver.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import {
  assertQuickRunBootPolicy,
  assertQuickRunEnvironment,
  assertQuickRunEnvKey,
  assertQuickRunProcessType,
  assertQuickRunProject,
  assertQuickRunReadinessUrl,
  assertQuickRunStopTimeoutMs,
  parseQuickRunEnvAssignment,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  QuickRunRestartPolicySchema,
} from './contract.ts';
import { type StartQuickRunResult, startQuickRun } from './lifecycle.ts';
import { loadOwnedQuickRunUnit } from './observe.ts';
import { parseSystemdServiceIdentity } from './ownership.ts';
import {
  assertQuickRunRootForSystemUnitDir,
  assertQuickRunSupportedHost,
} from './preflight.ts';

/** Selective in-place updates for an existing owned ad-hoc managed process. */
export interface UpdateQuickRunInput {
  name: string;
  env?: Readonly<Record<string, string>>;
  unsetEnv?: readonly string[];
  envFile?: string | null;
  port?: number | null;
  memoryMb?: number;
  cpuPercent?: number;
  restart?: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
  processType?: QuickRunProcessType | null;
  environment?: string;
  project?: string | null;
  boot?: DevStandBootPolicy;
  readinessUrl?: string | null;
  noRestart?: boolean;
  dryRun?: boolean;
  driver?: DevStandHostDriver;
}

function hasAnyUpdateField(input: UpdateQuickRunInput): boolean {
  return (
    (input.env !== undefined && Object.keys(input.env).length > 0) ||
    (input.unsetEnv !== undefined && input.unsetEnv.length > 0) ||
    input.envFile !== undefined ||
    input.port !== undefined ||
    input.memoryMb !== undefined ||
    input.cpuPercent !== undefined ||
    input.restart !== undefined ||
    input.stopTimeoutMs !== undefined ||
    input.processType !== undefined ||
    input.environment !== undefined ||
    input.project !== undefined ||
    input.boot !== undefined ||
    input.readinessUrl !== undefined
  );
}

/**
 * Update selected settings (environment variables, resource limits, restart policy, `processType`,
 * `environment`, `project`, `boot`, `readinessUrl`, `port`, `envFile`) of an existing owned ad-hoc
 * process in place without re-entering its command or working directory.
 */
export async function updateQuickRun(
  input: UpdateQuickRunInput,
): Promise<StartQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'update');
  if (!hasAnyUpdateField(input)) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      'update requires at least one setting to change (--env, --unset-env, --env-file, --port, --memory-mb, --cpu-percent, --restart, --stop-timeout-ms, --process-type, --environment, --project, --boot/--no-boot, or --readiness)',
    );
  }
  if (!input.dryRun) {
    assertQuickRunRootForSystemUnitDir(driver, 'update');
  }

  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(input.env)) {
      parseQuickRunEnvAssignment(`${key}=${value}`);
    }
  }
  if (input.unsetEnv !== undefined) {
    for (const key of input.unsetEnv) {
      assertQuickRunEnvKey(key);
    }
  }
  if (input.port !== undefined && input.port !== null) {
    if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65_535) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `--port must be an integer between 1 and 65535: ${input.port}`,
      );
    }
  }
  if (input.memoryMb !== undefined) {
    if (
      !Number.isSafeInteger(input.memoryMb) ||
      input.memoryMb < 1 ||
      input.memoryMb > 262_144
    ) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `--memory-mb must be an integer between 1 and 262144: ${input.memoryMb}`,
      );
    }
  }
  if (input.cpuPercent !== undefined) {
    if (
      !Number.isSafeInteger(input.cpuPercent) ||
      input.cpuPercent < 1 ||
      input.cpuPercent > 6_400
    ) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `--cpu-percent must be an integer between 1 and 6400: ${input.cpuPercent}`,
      );
    }
  }
  if (input.restart !== undefined) {
    const parsedRestart = QuickRunRestartPolicySchema.safeParse(input.restart);
    if (!parsedRestart.success) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `--restart must be on-failure, always, or no: ${String(input.restart)}`,
      );
    }
  }
  if (input.stopTimeoutMs !== undefined) {
    assertQuickRunStopTimeoutMs(input.stopTimeoutMs);
  }
  if (input.processType !== undefined && input.processType !== null) {
    assertQuickRunProcessType(input.processType);
    if (driver.platform !== 'darwin') {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--process-type is only supported on macOS (launchd)',
      );
    }
  }
  if (input.environment !== undefined) {
    assertQuickRunEnvironment(input.environment);
  }
  if (input.project !== undefined && input.project !== null) {
    assertQuickRunProject(input.project);
  }
  if (input.boot !== undefined) {
    assertQuickRunBootPolicy(input.boot);
  }
  if (input.readinessUrl !== undefined && input.readinessUrl !== null) {
    assertQuickRunReadinessUrl(input.readinessUrl);
  }

  const owned = await loadOwnedQuickRunUnit({ name: input.name, driver });
  const existing = owned.ownership;

  let preservedUser: string | undefined;
  let preservedGroup: string | undefined;
  let allowRoot = false;
  if (driver.platform === 'linux') {
    const rawRead = await readBoundedRegularFileNoFollow(owned.path);
    if (rawRead.status === 'present') {
      const identity = parseSystemdServiceIdentity(rawRead.bytes);
      preservedUser = identity.user;
      preservedGroup = identity.group;
      allowRoot = preservedUser === 'root';
    }
  }

  const mergedEnv: Record<string, string> = { ...existing.env };
  if (
    input.port !== undefined &&
    existing.port !== null &&
    mergedEnv.PORT === String(existing.port) &&
    input.env?.PORT === undefined
  ) {
    delete mergedEnv.PORT;
  }
  if (input.unsetEnv !== undefined) {
    for (const key of input.unsetEnv) {
      delete mergedEnv[key];
    }
  }
  if (input.env !== undefined) {
    Object.assign(mergedEnv, input.env);
  }

  const nextEnvFile = input.envFile !== undefined ? input.envFile : existing.envFile;
  const nextPort = input.port !== undefined ? input.port : existing.port;
  const nextProject =
    input.project === null ? undefined : (input.project ?? existing.project);
  const nextEnvironment = input.environment ?? existing.environment;
  const nextBoot = input.boot ?? existing.boot ?? 'auto';
  const nextProcessType =
    input.processType === null ? undefined : (input.processType ?? existing.processType);
  const nextReadinessUrl =
    input.readinessUrl === null
      ? undefined
      : (input.readinessUrl ?? existing.readinessUrl);

  return await startQuickRun({
    command: [existing.executable, ...existing.args],
    cwd: existing.cwd,
    name: existing.name,
    ...(nextProject !== undefined ? { project: nextProject } : {}),
    ...(nextEnvironment !== undefined ? { environment: nextEnvironment } : {}),
    boot: nextBoot,
    ...(nextReadinessUrl !== undefined ? { readinessUrl: nextReadinessUrl } : {}),
    ...(input.dryRun ? { dryRun: true } : {}),
    ...(input.noRestart ? { noRestart: true } : {}),
    env: mergedEnv,
    ...(nextEnvFile !== null ? { envFile: nextEnvFile } : {}),
    ...(nextPort !== null ? { port: nextPort } : {}),
    memoryMb: input.memoryMb ?? existing.memoryMb,
    cpuPercent: input.cpuPercent ?? existing.cpuPercent,
    ...(preservedUser !== undefined ? { user: preservedUser } : {}),
    ...(preservedGroup !== undefined ? { group: preservedGroup } : {}),
    ...(allowRoot ? { allowRoot: true } : {}),
    restart: input.restart ?? existing.restart,
    stopTimeoutMs: input.stopTimeoutMs ?? existing.stopTimeoutMs,
    ...(nextProcessType !== undefined ? { processType: nextProcessType } : {}),
    driver,
  });
}
