import { acquireRunScratch } from '../../../src/index.ts';
import { inspectNextjsRuntimePolicy } from '../../../src/nextjs-runtime-policy.ts';
import { inspectAvailabilityMeasurementPolicy } from '../../../src/release-availability-policy.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { assertReleasePlacementComplete } from '../contract/project.ts';
import { PM2_DEFAULT_STOP_TIMEOUT_MS } from '../contract/stop-timeout.ts';
import { declaredNodePortsByVariable } from '../deployment/placement.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { assertIncomingMigrationsSafe } from '../engine/incoming-migrations.ts';
import {
  describeReleaseTreeFilesMissing,
  releaseTreeFilesNotCommitted,
} from '../engine/release-tree.ts';
import { assertProductReleaseTreeReady } from '../product/product-release-preflight.ts';
import { readReleasePassportFacts } from '../release/passport-read.ts';
import { buildRuntimeProgram } from '../runtime/artifact.ts';
import { boundReleaseRunnerProgram } from './release-runner-program.ts';

/**
 * What a deploy refuses after its tag is published, asked before it is.
 *
 * The refusals of a deploy that depend only on the tree: a passport that leaves a half of the
 * placement neither declared nor declared absent or places a site on a role that reads no port,
 * a file the node reads from the release tree that no commit will hold, the operational runner's native graph (compiled against its entrypoint's StitchKit),
 * the product version with its release notes, and the migrations it brings without a
 * verdict. A deploy finds them after its tag reached origin, so the fix ships under the next number;
 * `release:check` runs the same packaging and the same migration judgement first.
 */
export async function runPreDeployChecks(
  config: Pick<
    ReleaseDeployConfig,
    'project' | 'projectRoot' | 'runnerEntrypoint' | 'generatedRunner'
  >,
  announce: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  announce(
    '→ engine check scope: validates the project, passport and runner; single-command deploy additionally requires a validated componentGraph before publication',
  );
  if (config.project.runtimeManifest) {
    const passport = readReleasePassportFacts(config.projectRoot);
    assertReleasePlacementComplete({ project: config.project, ...passport });
    announce('✓ the passport declares every port and route, or why there is none');
    /* Every placed site names a role this release delivers its port to, as the node asks. */
    const environment = resolveReleaseObservationIdentity(config.project)?.environment;
    if (environment !== undefined) {
      declaredNodePortsByVariable({
        project: config.project,
        placements: passport.placements,
        environment,
      });
      announce('✓ every placed site reaches a role that reads its port');
    }
  }
  if (await isGitCheckout(config.projectRoot)) {
    /*
     * A file the commit cannot hold as the tree stands — nowhere, or ignored by Git until it is
     * added past the ignore — is refused. One only in the working tree is a commit away — a check
     * runs before it, as the check of a DevKit update does — and is named for the commit.
     */
    const files = await releaseTreeFilesNotCommitted(config.projectRoot, config.project);
    const refused = files.filter((one) => one.state !== 'uncommitted');
    if (refused.length > 0)
      throw new Error(
        `release-tree-file-missing: ${describeReleaseTreeFilesMissing(refused)}`,
      );
    const uncommitted = files.map((one) => one.file);
    announce(
      uncommitted.length > 0
        ? `⚠ ${uncommitted.join(', ')}: in the working tree and not in the commit; commit before the release, the node reads it from the release tree`
        : '✓ the commit holds every file the node reads from the release tree',
    );
  } else
    announce(
      '⚠ the project root is not a Git checkout: the files the node reads from the release tree are not asked of a commit',
    );
  const productUnit = config.project.productRelease?.unit;
  if (productUnit) {
    const { version, notes } = await assertProductReleaseTreeReady({
      root: config.projectRoot,
      unit: productUnit,
    });
    announce(
      notes === 'version'
        ? `✓ the product version ${version} is one its strategy reads, and its release notes exist`
        : notes === 'unreleased'
          ? `✓ the product version ${version} is named. The next version's notes exist under "## Unreleased"`
          : notes === 'superseded'
            ? `⚠ the product version ${version} is named and "## Unreleased" has no notes yet: deploy will carry notes from ${version} only if the target deployment proves ${version} failed and never served; otherwise add notes under "## Unreleased"`
            : `✓ the product version ${version} is named and the delivery is its tag's; its notes are in the tagged commit`,
    );
  } else if (config.project.runtimeManifest) {
    if (config.project.productReleaseNotApplicable) {
      announce(
        `✓ productRelease omitted by declaration: ${config.project.productReleaseNotApplicable}`,
      );
    } else {
      announce(
        `⚠ ${config.project.id} declares no productRelease: releases carry only a commit SHA and host-apps-snapshot reports no product version; declare project.productRelease or productReleaseNotApplicable with a reason`,
      );
    }
  }
  /*
   * A process that declares no stop window is signalled and, 1.6 s later, killed: the supervisor's
   * default says nothing about work the application drains on the signal, and a journal that reads
   * the kill as an abnormal exit names no cause. The project that drains states its window; one that
   * does not is told, and the release goes on, because only the project knows which it is.
   */
  if (config.project.processSupervisor.id === 'pm2')
    for (const process of config.project.processes)
      if (process.stopTimeoutMs === undefined)
        announce(
          `⚠ ${process.name} declares no stopTimeoutMs: PM2 kills it ${PM2_DEFAULT_STOP_TIMEOUT_MS} ms after the stop signal; declare the window it needs to drain`,
        );
  const systemdBindings =
    config.project.processSupervisor.runtimeBindings?.kind === 'systemd'
      ? config.project.processSupervisor.runtimeBindings.processes
      : undefined;
  const nextjsPolicy = inspectNextjsRuntimePolicy({
    supervisorId: config.project.processSupervisor.id,
    processes: config.project.processes.map((process) => {
      const boot = systemdBindings?.[process.name]?.boot;
      const interpreter = process.interpreter ?? boot?.launcher;
      const interpreterArgs = process.interpreterArgs ?? boot?.launcherArgs;
      const args = process.args ?? boot?.args;
      return {
        name: process.name,
        executable: process.executable,
        ...(interpreter === undefined ? {} : { interpreter }),
        ...(interpreterArgs === undefined
          ? {}
          : { interpreterArgs: [...interpreterArgs] }),
        ...(args === undefined ? {} : { args: [...args] }),
        outputs: process.outputs,
        runtimeStatePaths: process.runtimeStatePaths,
        ...(process.stopExitPolicy === undefined
          ? {}
          : { stopExitPolicy: process.stopExitPolicy }),
      };
    }),
  });
  for (const finding of nextjsPolicy.findings) announce(`⚠ ${finding.detail}`);
  const hasHttpSurface =
    (config.project.runtimeManifest?.routes?.length ?? 0) > 0 ||
    (config.project.runtimeManifest?.targets?.some(
      (target) => target.kind === 'static',
    ) ??
      false) ||
    (config.project.environmentNames?.ports?.length ?? 0) > 0 ||
    config.project.processes.some((proc) => proc.portEnv.length > 0) ||
    config.project.probes.some((probe) => probe.phase === 'public');
  const availabilityPolicy = inspectAvailabilityMeasurementPolicy({
    targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
    hasAvailabilityMeasurement: config.project.availabilityMeasurement !== undefined,
    ...(config.project.availabilityMeasurementNotApplicable === undefined
      ? {}
      : {
          availabilityMeasurementNotApplicable:
            config.project.availabilityMeasurementNotApplicable,
        }),
    hasHttpSurface,
  });
  if (availabilityPolicy.status === 'failed') {
    throw new Error(
      `availability-measurement-policy-failed: ${availabilityPolicy.detail}`,
    );
  }
  if (availabilityPolicy.status === 'warning') {
    announce(`⚠ ${availabilityPolicy.detail}`);
  } else if (
    availabilityPolicy.reason === 'measured' ||
    availabilityPolicy.reason === 'declared-not-applicable'
  ) {
    announce(`✓ ${availabilityPolicy.detail}`);
  }
  const runner = await boundReleaseRunnerProgram(config);
  const scratch = await acquireRunScratch({ prefix: 'devkit-pre-deploy-check' });
  try {
    await buildRuntimeProgram({
      entrypoint: runner.entrypoint,
      ...(runner.files ? { files: runner.files, graphEntry: runner.graphRoot } : {}),
      root: scratch.root,
      entry: 'release-runner.js',
    });
    announce('✓ the release program packages as a deploy packages it');
  } finally {
    await scratch.release();
  }
  const database = config.project.database;
  if (!database) return;
  const unit = config.project.productRelease?.unit;
  if (!unit) {
    announce(
      '→ incoming migration scan skipped: the project names no release unit, so there is no previous release tag to compare with; production remains the judge',
    );
    return;
  }
  const git = async (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: config.projectRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  const head = await git(['rev-parse', 'HEAD']);
  const tag = await git([
    'describe',
    '--tags',
    '--abbrev=0',
    '--match',
    `${unit.tagPrefix}*`,
    'HEAD',
  ]);
  if (head.exitCode !== 0 || tag.exitCode !== 0) {
    announce(
      `→ incoming migration scan skipped: no ${unit.tagPrefix}* tag precedes HEAD; production judges a first release`,
    );
    return;
  }
  const previous = await git(['rev-parse', `${tag.stdout}^{commit}`]);
  await assertIncomingMigrationsSafe({
    adapter: database.adapter,
    repositoryRoot: config.projectRoot,
    sha: head.stdout,
    previousSha: previous.exitCode === 0 ? previous.stdout : null,
    announce,
  });
  announce(`✓ migrations since ${tag.stdout} carry the verdicts production asks for`);
}

async function isGitCheckout(root: string): Promise<boolean> {
  const inside = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--is-inside-work-tree'],
    cwd: root,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return inside.exitCode === 0 && inside.stdout.trim() === 'true';
}
