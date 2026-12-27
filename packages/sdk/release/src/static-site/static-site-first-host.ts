import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  accessToolsPackage,
  DEPLOYMENT_ACCESS_TOOLS,
} from '../engine/deployment-access.ts';
import { prepareFirstHostUnderLock } from '../node/first-host-prepare-locked.ts';
import { readReleasePlacements } from '../release/passport-read.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { runServingRunner } from '../transports/serving-runner.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import {
  describeStaticSiteHostReadiness,
  inspectStaticSiteHost,
  type StaticSiteHostCheck,
  type StaticSiteHostReadiness,
  StaticSiteHostReadinessSchema,
  staticSiteReadinessStatus,
} from './static-site-host-readiness.ts';
import { inspectStaticSiteProducer } from './static-site-producer-readiness.ts';

/** The names the passport places this deployment's site on. */
export function declaredSiteDomains(
  config: ReleaseDeployConfig<RepositoryReleaseProject>,
): string[] {
  const environment = resolveReleaseObservationIdentity(config.project)?.environment;
  const targets = new Set(
    (config.project.runtimeManifest?.targets ?? [])
      .filter((target) => target.kind === 'static')
      .map((target) => target.id),
  );
  return readReleasePlacements(config.projectRoot)
    .filter(
      (site) =>
        targets.has(site.target) &&
        (environment === undefined || site.environment === environment),
    )
    .map((site) => site.domain)
    .sort();
}

/** The node's own answer, from the release's runner staged there and removed afterwards. */
async function nodeChecks(
  config: ReleaseDeployConfig,
  domains: readonly string[],
  executables: { ssh?: string; scp?: string } | undefined,
  prepare: boolean,
): Promise<StaticSiteHostCheck[]> {
  const head = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  if (prepare) {
    const prepared = await runServingRunner({
      config,
      sha: head,
      command: buildRemoteShellCommand(['prepare-first-host']),
      lock: true,
      purpose: 'first-host prepare',
      ...(executables ? { executables } : {}),
    });
    if (prepared.exitCode !== 0)
      throw new Error(`first-host-prepare-failed: ${prepared.stderr || prepared.stdout}`);
  }
  const asked = await runServingRunner({
    config,
    sha: head,
    command: buildRemoteShellCommand([
      'site-readiness',
      ...domains.flatMap((domain) => ['--domain', domain]),
    ]),
    lock: false,
    purpose: 'site readiness',
    ...(executables ? { executables } : {}),
  });
  if (asked.exitCode !== 0)
    throw new Error(
      `site-readiness-unanswered: the node did not answer: ${asked.stderr || asked.stdout}`,
    );
  return StaticSiteHostReadinessSchema.parse(JSON.parse(asked.stdout)).checks;
}

/** What stands in for the profile and the nginx of a node that is this machine. */
type ThisNode = Pick<
  Parameters<typeof inspectStaticSiteHost>[0],
  'profileFile' | 'surface'
>;

const NODE_TOOLS = ['bun', 'git', 'tar', ...DEPLOYMENT_ACCESS_TOOLS] as const;

/** The same answer on a node that is this machine: read here, with no SSH to itself. */
async function thisNodeChecks(
  config: ReleaseDeployConfig,
  domains: readonly string[],
  thisNode: ThisNode,
  prepare: boolean,
): Promise<StaticSiteHostCheck[]> {
  const absent = NODE_TOOLS.filter((tool) => Bun.which(tool) === null);
  if (absent.length > 0) return [absentTools(absent, 'this machine')];
  if (prepare) await prepareFirstHostUnderLock({ project: config.project });
  return (await inspectStaticSiteHost({ ...thisNode, project: config.project, domains }))
    .checks;
}

function absentTools(tools: readonly string[], node: string): StaticSiteHostCheck {
  const named = tools.join(', ');
  return {
    id: 'node-tools',
    status: 'missing',
    detail: `${node} has no ${named} on the PATH`,
    remediation: `Install ${named} on ${node} where a non-interactive shell finds them${accessToolsPackage(tools)}`,
  };
}

/** The answer of a node reached over SSH. */
async function boundNodeChecks(
  config: ReleaseDeployConfig,
  domains: readonly string[],
  executables: { ssh?: string; scp?: string } | undefined,
  prepare: boolean,
): Promise<StaticSiteHostCheck[]> {
  /* The runner is run by bun; a node without it is told so before a runner is staged for nothing. */
  const asked = await targetSsh({
    ssh: executables?.ssh ?? 'ssh',
    target: config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      `for tool in ${NODE_TOOLS.join(' ')}; do command -v "$tool" >/dev/null || echo "$tool"; done`,
    ]),
  });
  const tools = await runStageCommand({
    command: asked.command,
    args: asked.args,
    cwd: config.projectRoot,
    descendants: asked.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (tools.exitCode !== 0)
    return [
      {
        id: 'node-tools',
        status: 'missing',
        detail: `${config.project.sshHost} did not answer over ssh: ${tools.stderr || 'no output'}`,
        remediation: `Make ${config.project.sshHost} answer a non-interactive ssh command from this machine`,
      },
    ];
  const absent = tools.stdout.split('\n').filter(Boolean);
  if (absent.length > 0) return [absentTools(absent, config.project.sshHost)];
  return await nodeChecks(config, domains, executables, prepare);
}

/**
 * Ask the node whether it is ready for the first release of this site, from the machine that
 * will deploy it.
 *
 * The question is answered by the release's own runner, staged on the node exactly as a deploy
 * stages it and removed afterwards: the node reads its own profile, its own nginx and its own
 * disk, with the code that will later install the route. Nothing on the node is changed unless
 * `--prepare` is passed to create the bare repository and empty product release registry.
 *
 * `thisNode` says that the node is this machine: the same questions are asked here.
 */
export async function runStaticSiteFirstHostCommand(input: {
  config: ReleaseDeployConfig;
  thisNode?: ThisNode;
  args?: string[];
  executables?: { ssh?: string; scp?: string };
  write?: (line: string) => void;
}): Promise<StaticSiteHostReadiness> {
  const args = input.args ?? [];
  const prepare = args.length === 1 && args[0] === '--prepare';
  if (args.length > 0 && !prepare)
    throw new Error(
      'static site first-host command accepts no paths or commands (only optional --prepare)',
    );
  const { config } = input;
  const domains = declaredSiteDomains(config);
  if (domains.length === 0)
    throw new Error(
      'site-domain-undeclared: the passport places no site of this deployment on a name (domain.sites[] with the target of the site and no port)',
    );
  const producer = await inspectStaticSiteProducer(config);
  const node = input.thisNode
    ? await thisNodeChecks(config, domains, input.thisNode, prepare)
    : await boundNodeChecks(config, domains, input.executables, prepare);
  const checks = [...producer, ...node];
  const readiness = StaticSiteHostReadinessSchema.parse({
    schema: 'static-site-host-readiness/v1',
    siteId: config.project.id,
    status: staticSiteReadinessStatus(checks),
    checkedAt: new Date().toISOString(),
    checks,
  });
  const write = input.write ?? console.log;
  for (const line of describeStaticSiteHostReadiness(readiness)) write(line);
  return readiness;
}
