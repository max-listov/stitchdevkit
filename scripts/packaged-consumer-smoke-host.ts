import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';
import { runPackagedRuntimeOwnerSmoke } from './packaged-runtime-owner-smoke.ts';

/** Every command of the packaged smoke finishes inside its own deadline; an install and a build are the longest. */
const SMOKE_COMMAND_TIMEOUT_MS = 10 * 60_000;
const SMOKE_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

export async function runSmokeOutcome(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outcome = await runFiniteCommand({
    argv: [input.command, ...input.args],
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector(input.env ?? {}),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: SMOKE_OUTPUT_MAX_BYTES } },
    timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
  });
  /*
   * A signalled command exits with no code and an empty stderr, which reads as a
   * silent failure. Naming the signal is what turned "git add failed" into
   * "git add was killed", and the difference cost several passes to find.
   */
  if (outcome.exitCode === null)
    throw new Error(
      `Command killed by ${outcome.signal}: ${input.command} ${input.args.join(' ')}`,
    );
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

export async function runSmokeCommand(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}): Promise<string> {
  const outcome = await runSmokeOutcome(input);
  if (outcome.exitCode !== 0) {
    throw new Error(
      `Command failed (${outcome.exitCode}): ${input.command} ${input.args.join(' ')}\n${outcome.stderr}`,
    );
  }
  return outcome.stdout;
}

/*
 * What two reads of the same host must agree on: everything but the moments and the live
 * measurements. A process that runs between the two reads moves its uptime, CPU and memory and
 * the time each was captured, and on a host running live workloads that made the comparison red.
 */
const MEASURED_SNAPSHOT_FIELDS = new Set([
  'capturedAt',
  'checkedAt',
  'uptimeMs',
  'cpuUsageNSec',
  'cpuUsageNSecExact',
  'cpuPercent',
  'memoryCurrentBytes',
  'memoryPeakBytes',
  'memoryHighBytes',
  'memoryLimitBytes',
  'tasksCurrent',
  'metricEvidence',
]);

function stableSnapshot(snapshot: unknown): string {
  return JSON.stringify(snapshot, (key, value) =>
    MEASURED_SNAPSHOT_FIELDS.has(key) ? undefined : value,
  );
}

/** Install the host programs from the packed package and check what the receipt says was installed. */
async function installHostApps(
  releaseRoot: string,
  hostRoot: string,
  prebuiltNodeBinary?: string,
) {
  await writeFile(
    path.join(releaseRoot, 'install-host.ts'),
    [
      "import { copyFile, rm } from 'node:fs/promises';",
      "import path from 'node:path';",
      "import { installHostApps } from 'stitchdevkit/release';",
      'const [prebuilt] = process.argv.slice(2);',
      'async function stageBinary(source: string, output: string) {',
      '  await rm(output, { force: true });',
      '  await copyFile(source, output);',
      '}',
      `const receipt = await installHostApps({packageRoot:path.join(import.meta.dir,'node_modules/stitchdevkit'),targetRoot:${JSON.stringify(hostRoot)},nodeId:'smoke-node',...(prebuilt?{buildBinary:(_entrypoint,output)=>stageBinary(prebuilt,output)}:{})});`,
      'console.log(JSON.stringify(receipt));',
    ].join('\n'),
  );
  const installReceipt = JSON.parse(
    await runSmokeCommand({
      command: 'bun',
      args: [
        'install-host.ts',
        ...(prebuiltNodeBinary === undefined ? [] : [prebuiltNodeBinary]),
      ],
      cwd: releaseRoot,
    }),
  );
  if (installReceipt.schema !== 'host-apps-install-receipt/v2') {
    throw new Error('Packaged host installer returned an invalid receipt');
  }
  /* Keyed by the name on disk, which is also the name in a wire allowlist. */
  for (const command of [
    'apps',
    'node-release-runs-read',
    'node-maintenance-receipt-read',
    'node-release-log-follow',
    'node-read-service',
  ]) {
    if (typeof installReceipt.commands?.[command] !== 'string') {
      throw new Error(`Packaged host installer omitted ${command}`);
    }
  }
  const nodeReadService = installReceipt.commands?.['node-read-service'];
  if (typeof nodeReadService !== 'string')
    throw new Error('Packaged host installer omitted node-read-service');
  /*
   * And the reads that moved to the contract are not on the machine at all.
   * A command removed from the source list and still installed is the state
   * this whole change exists to leave behind, and it is invisible from the
   * source tree — only an install receipt can say what a node received.
   */
  for (const withdrawn of [
    'node-surface-read',
    'node-targets-read',
    'node-release-observation-read',
    'node-release-receipt-read',
    'node-release-log-read',
  ]) {
    if (installReceipt.commands?.[withdrawn] !== undefined) {
      throw new Error(`Packaged host installer still installs ${withdrawn}`);
    }
  }
  const executable: unknown = installReceipt.executable;
  if (typeof executable !== 'string')
    throw new Error('Packaged host installer omitted its executable');
  return { executable, nodeReadService };
}

/** The installed `apps` program answers without the consumer's dependencies on the machine. */
async function probeInstalledApps(
  releaseRoot: string,
  hostRoot: string,
  executable: string,
): Promise<void> {
  const nodeEnvironment = { DEVKIT_NODE_ROOT: hostRoot };
  const absentCutoverRoot = path.join(hostRoot, 'absent-cutover-target');
  const cutoverPreviewFile = path.join(releaseRoot, 'identity-cutover-preview.json');
  await writeFile(
    cutoverPreviewFile,
    JSON.stringify({
      schema: 'host-apps-identity-cutover-request/v1',
      sourceIdentity: {
        schemaVersion: 1,
        projectId: 'missing-source',
        deploymentId: 'primary',
        environment: 'production',
      },
      targetRuntimeRoot: absentCutoverRoot,
      targetReleaseSha: '0'.repeat(40),
      expectedCatalogRevision: 0,
    }),
  );
  const call = (args: string[]) =>
    runSmokeCommand({
      command: executable,
      args,
      cwd: releaseRoot,
      env: nodeEnvironment,
    });
  const callOutcome = (args: string[]) =>
    runSmokeOutcome({
      command: executable,
      args,
      cwd: releaseRoot,
      env: nodeEnvironment,
    });
  const [
    installedSnapshotText,
    explicitSnapshotText,
    help,
    cutoverPreview,
    status,
    logs,
  ] = await Promise.all([
    call(['--json']),
    call(['list', '--json']),
    call(['--help']),
    callOutcome(['identity-cutover-preview', cutoverPreviewFile, '--json']),
    callOutcome(['status', 'missing/process', '--json']),
    callOutcome(['logs', 'missing/process', '-f', '--json']),
  ]);
  const installedSnapshot = JSON.parse(installedSnapshotText);
  if (installedSnapshot.schema !== 'host-apps-snapshot/v3') {
    throw new Error('Packaged host executable returned an invalid snapshot');
  }
  const explicitSnapshot = JSON.parse(explicitSnapshotText);
  if (stableSnapshot(explicitSnapshot) !== stableSnapshot(installedSnapshot)) {
    throw new Error('Packaged apps default command changed canonical snapshot fields');
  }
  if (
    !help.includes('Commands:') ||
    !help.includes('restart') ||
    !help.includes('identity-cutover-preview') ||
    !help.includes('identity-cutover-execute')
  ) {
    throw new Error('Packaged apps help surface is incomplete');
  }
  const cutoverOutcome = JSON.parse(cutoverPreview.stdout);
  if (
    cutoverPreview.exitCode !== 1 ||
    cutoverOutcome.schema !== 'host-apps-identity-cutover-preview/v1' ||
    cutoverOutcome.status !== 'refused' ||
    cutoverOutcome.reason !== 'source-deployment-not-found' ||
    (await Bun.file(absentCutoverRoot).exists())
  ) {
    throw new Error('Packaged identity cutover preview is not read-only or typed');
  }
  if (status.exitCode !== 2 || JSON.parse(status.stdout).status !== 'not-found') {
    throw new Error('Packaged apps positional routing or exit policy changed');
  }
  const logOutcome = JSON.parse(logs.stdout);
  if (
    logs.exitCode !== 1 ||
    logOutcome.schema !== 'host-apps-log-slice/v1' ||
    logOutcome.status !== 'unavailable' ||
    logOutcome.reason !== 'target-unavailable'
  ) {
    throw new Error('Packaged apps alias routing or exit policy changed');
  }
}

/** Install host programs and verify the runtime-owner service while `node_modules` remains in place. */
export async function installAndSmokeRuntimeOwner(
  releaseRoot: string,
  hostRoot: string,
  runtimeOwnerSmoke:
    | Parameters<typeof runPackagedRuntimeOwnerSmoke>[0]['fixture']
    | undefined,
  options: { prebuiltNodeBinary?: string } = {},
): Promise<{ executable: string; nodeReadService: string }> {
  if (!runtimeOwnerSmoke)
    throw new Error('Packaged runtime owner smoke fixture was not prepared');
  const installed = await installHostApps(
    releaseRoot,
    hostRoot,
    options.prebuiltNodeBinary,
  );
  await runPackagedRuntimeOwnerSmoke({
    fixture: runtimeOwnerSmoke,
    nodeBinary: installed.nodeReadService,
    cwd: releaseRoot,
  });
  return installed;
}

/** Hide `releaseRoot/node_modules` briefly to prove the installed `apps` binary needs no consumer dependencies. */
export async function probeHostInstallWithoutDependencies(
  releaseRoot: string,
  hostRoot: string,
  executable: string,
): Promise<void> {
  const dependencyTree = path.join(releaseRoot, 'node_modules');
  const hiddenDependencyTree = path.join(releaseRoot, 'node_modules.packaged-smoke');
  await rename(dependencyTree, hiddenDependencyTree);
  try {
    await probeInstalledApps(releaseRoot, hostRoot, executable);
  } finally {
    await rename(hiddenDependencyTree, dependencyTree);
  }
}

/** The host install of the packed package, and the proof that its programs need nothing the consumer installed. */
export async function smokeHostInstall(
  releaseRoot: string,
  hostRoot: string,
  runtimeOwnerSmoke:
    | Parameters<typeof runPackagedRuntimeOwnerSmoke>[0]['fixture']
    | undefined,
  options: { prebuiltNodeBinary?: string } = {},
): Promise<void> {
  const installed = await installAndSmokeRuntimeOwner(
    releaseRoot,
    hostRoot,
    runtimeOwnerSmoke,
    options,
  );
  await probeHostInstallWithoutDependencies(releaseRoot, hostRoot, installed.executable);
}
