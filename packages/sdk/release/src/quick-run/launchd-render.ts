import type { LaunchdPlistConfig } from 'stitchkit/service-host';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import {
  type ManagedLaunchdLauncher,
  quickRunLaunchdLabel,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../supervisor/launchd-managed-plist.ts';
import {
  assertQuickRunBootPolicy,
  assertQuickRunEnvironment,
  assertQuickRunName,
  assertQuickRunProcessType,
  assertQuickRunProject,
  assertQuickRunReadinessUrl,
  assertQuickRunStopTimeoutMs,
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  DEFAULT_QUICK_RUN_RESTART_SEC,
  parseQuickRunEnvAssignment,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
} from './contract.ts';
import { mapLaunchdRefusal, quickRunLaunchdLogPath } from './observe.ts';

function mapRestartPolicyToKeepAlive(
  restart: QuickRunRestartPolicy,
): LaunchdPlistConfig['keepAlive'] {
  if (restart === 'always') return true;
  if (restart === 'on-failure') return { successfulExit: false };
  return false;
}

/** Validate, render, and stamp a managed macOS LaunchAgent plist for a quick-run process. */
export async function renderQuickRunLaunchdPlist(input: {
  name: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  cwd: string;
  declaredExecutable: string;
  resolvedExecutable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  envFile: string | null;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs: number;
  processType?: QuickRunProcessType;
  homeDir: string;
  launchdLogRoot: string;
  launcher: ManagedLaunchdLauncher;
}): Promise<{
  label: string;
  logPath: string;
  contents: string;
  contentSha256: string;
}> {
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
  if (input.args.length > 64) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `devkit process accepts at most 64 command arguments (received ${input.args.length})`,
    );
  }
  if (
    input.port !== null &&
    (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65_535)
  ) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `port must be an integer between 1 and 65535 (received ${input.port})`,
    );
  }
  for (const [key, value] of Object.entries(input.env)) {
    parseQuickRunEnvAssignment(`${key}=${value}`);
  }
  const processType =
    input.processType !== undefined
      ? assertQuickRunProcessType(input.processType)
      : undefined;
  const label = quickRunLaunchdLabel(name);
  const logPath = quickRunLaunchdLogPath(input.launchdLogRoot, name);
  const mergedEnv: Record<string, string> = { ...input.env };
  if (input.port !== null && mergedEnv.PORT === undefined) {
    mergedEnv.PORT = String(input.port);
  }
  const sortedEnv = Object.fromEntries(
    Object.entries(mergedEnv).sort(([left], [right]) => left.localeCompare(right)),
  );
  const stopTimeoutMs = assertQuickRunStopTimeoutMs(input.stopTimeoutMs);
  const exitTimeoutSec = Math.max(1, Math.ceil(stopTimeoutMs / 1_000));
  const programArguments: [string, ...string[]] = [
    input.resolvedExecutable,
    ...input.args,
  ];

  try {
    const plistXml = await renderManagedLaunchdPlist({
      label,
      programArguments,
      launcher: input.launcher,
      workingDirectory: input.cwd,
      homeDir: input.homeDir,
      ...(input.envFile !== null ? { envFiles: [input.envFile] } : {}),
      env: input.env,
      port: input.port,
      runAtLoad: boot !== 'manual',
      keepAlive: mapRestartPolicyToKeepAlive(input.restart),
      throttleInterval: DEFAULT_QUICK_RUN_RESTART_SEC,
      exitTimeoutSec,
      ...(processType !== undefined ? { processType } : {}),
      standardOutPath: logPath,
      standardErrorPath: logPath,
    });
    const stamped = stampManagedLaunchdPlist(plistXml, 'quick-run', {
      name,
      ...(project !== undefined ? { project } : {}),
      ...(stampedEnvironment !== undefined ? { environment: stampedEnvironment } : {}),
      ...(stampedBoot !== undefined ? { boot: stampedBoot } : {}),
      ...(readinessUrl !== undefined ? { readinessUrl } : {}),
      cwd: input.cwd,
      executable: input.declaredExecutable,
      args: [...input.args],
      env: sortedEnv,
      envFile: input.envFile,
      port: input.port,
      memoryMb: input.memoryMb,
      cpuPercent: input.cpuPercent,
      restart: input.restart,
      stopTimeoutMs,
      ...(processType !== undefined ? { processType } : {}),
      logPath,
    });
    return {
      label,
      logPath,
      contents: stamped.contents,
      contentSha256: stamped.contentSha256,
    };
  } catch (error) {
    mapLaunchdRefusal(error);
  }
}
