import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import {
  bindReleaseProject,
  type ReachableReleaseProject,
  type ReleaseProject,
  type RepositoryReleaseProject,
  reachableReleaseProject,
} from '../contract/project.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { DeploymentTrafficRead } from '../deployment/deployment-traffic.ts';
import {
  type DeploymentFactsRead,
  nodePolicyDirectory,
  readThisNodeDeploymentFacts,
} from '../deployment/node-facts.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  type DeploymentBinding,
  DeploymentBindingSchema,
  deploymentBindCommand,
  deploymentBindingRelativePath,
  judgeDeploymentBindingText,
} from '../node/policy/deployment-binding-contract.ts';
import type { NodeAsk } from '../transports/node-ask.ts';

const MAX_BINDING_BYTES = 65_536;

export const DevkitBindOutputSchema = z.strictObject({
  schema: z.literal('devkit-bind/v1'),
  status: z.enum(['bound', 'refused']),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  node: z.string().min(1),
  file: z.string().min(1),
  lines: z.array(z.string()),
});
type DevkitBindOutput = z.infer<typeof DevkitBindOutputSchema>;

/** Where this machine keeps its deployment bindings; the machine's own `/` (or `DEVKIT_NODE_ROOT`) by default. */
export interface ReadDeploymentBindingOptions {
  /** The root the machine's `/etc` lives under; `/` by default, a scratch root in a test. */
  readonly targetRoot?: string;
}

/** Where this machine keeps its bindings and how it asks a node; the machine's own by default. */
export interface ReleaseNodeBindingContext extends ReadDeploymentBindingOptions {
  /** How a bound node is asked for its facts; `apps deployment-facts` over SSH by default. */
  askNode?: (input: {
    identity: ReleaseObservationIdentity;
    environmentLink: string;
    node: NodeAsk;
    cwd: string;
  }) => Promise<DeploymentFactsRead>;
  /** How a bound node is asked for its traffic; `apps deployment-traffic` over SSH by default. */
  askTraffic?: (input: {
    identity: ReleaseObservationIdentity;
    node: NodeAsk;
    cwd: string;
  }) => Promise<DeploymentTrafficRead>;
  now?: () => Date;
}

/** A command that needs a node and cannot reach its facts, by its code. */
export class ReleaseNodeBindingRefusal extends ReleaseRefusal {
  constructor(
    override readonly code:
      | 'deployment-binding-missing'
      | 'deployment-binding-invalid'
      | 'deployment-binding-environment-undeclared'
      | 'deployment-identity-undeclared',
    message: string,
  ) {
    super(code, message);
    this.name = 'ReleaseNodeBindingRefusal';
  }
}

function historyDirectory(context: ReleaseNodeBindingContext, name: string): string {
  return path.join(
    hostAppsPlatformPaths(
      context.targetRoot === undefined ? {} : { targetRoot: context.targetRoot },
    ).stateRoot,
    name,
  );
}

/** The deployment a project releases: its identity, which names the environment it binds. */
export function deploymentIdentityOf(
  project: RepositoryReleaseProject,
): ReleaseObservationIdentity {
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity)
    throw new ReleaseNodeBindingRefusal(
      'deployment-identity-undeclared',
      `${project.id} declares no deployment (observation or deployment), so no node can be bound to it`,
    );
  return identity;
}

/** The binding of a deployment on this machine, as `bind` wrote it; refused by name when absent. */
export async function readDeploymentBinding(
  identity: ReleaseObservationIdentity,
  context: ReadDeploymentBindingOptions = {},
): Promise<DeploymentBinding> {
  const environment = identity.environment;
  const relative = deploymentBindingRelativePath({
    project: identity.projectId,
    environment,
  });
  const file = path.join(nodePolicyDirectory(context.targetRoot), relative);
  let text: string;
  try {
    text = await readBoundedRegularFile(file, MAX_BINDING_BYTES);
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
    throw new ReleaseNodeBindingRefusal(
      'deployment-binding-missing',
      `${identity.projectId}/${environment} is bound to no node on this machine (${file}); bind it: ${deploymentBindCommand(environment)}`,
    );
  }
  const verdict = judgeDeploymentBindingText(text, relative);
  if (verdict.verdict === 'refused')
    throw new ReleaseNodeBindingRefusal(
      'deployment-binding-invalid',
      `${verdict.said}; bind it again: ${deploymentBindCommand(environment)}`,
    );
  return DeploymentBindingSchema.parse(JSON.parse(text));
}

/**
 * The project on the release machine: the repository half, the facts its bound node answered and
 * the alias the binding names. The node is asked over SSH the way the release goes, or here when
 * the release runs in this checkout (`--local`): a node that is this machine is never reached by
 * SSH to itself.
 */
export async function releaseMachineProject(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  local: boolean;
  context: ReleaseNodeBindingContext;
}): Promise<{
  project: ReachableReleaseProject;
  answer: DeploymentFactsRead;
  node: NodeAsk;
}> {
  const identity = deploymentIdentityOf(input.project);
  const binding = await readDeploymentBinding(identity, input.context);
  const node: NodeAsk = input.local
    ? { mode: 'local' }
    : {
        mode: 'ssh',
        sshHost: binding.node,
        ...(input.project.sshAgent ? { sshAgent: input.project.sshAgent } : {}),
      };
  // load-on-demand: only a release machine asks a node; a runner on the node reads its own facts.
  const ask =
    input.context.askNode ??
    (await loadOnDemand(() => import('../transports/node-ask.ts')))
      .askNodeDeploymentFacts;
  const answer = await ask({
    identity,
    environmentLink: input.project.environmentLink,
    node,
    cwd: input.projectRoot,
  });
  /*
   * The release machine stages the release under the root the node will use: the one it holds,
   * or the one it issues under its apps root, which is the same path the engine assigns there.
   */
  return {
    project: reachableReleaseProject(
      bindReleaseProject(input.project, {
        ...answer.facts,
        runtimeRoot: answer.deploymentRoot,
      }),
      binding.node,
    ),
    answer,
    node,
  };
}

/**
 * The project on the node itself: the repository half and what this node's profile and registry
 * answer. It needs no binding: the deployment's identity is the declaration's, and the rest is the
 * node's. The engine is handed the node's apps root as the base it issues roots under.
 */
export async function nodeProject(input: {
  project: RepositoryReleaseProject;
  context: ReleaseNodeBindingContext;
}): Promise<{ project: ReleaseProject; answer: DeploymentFactsRead }> {
  const targetRoot = input.context.targetRoot;
  const answer = await readThisNodeDeploymentFacts({
    identity: deploymentIdentityOf(input.project),
    environmentLink: input.project.environmentLink,
    ...(targetRoot === undefined ? {} : { targetRoot }),
  });
  return { project: bindReleaseProject(input.project, answer.facts), answer };
}

/**
 * `devkit bind <env> --node <ssh alias>`: write the binding of this project's environment
 * through the node policy, which judges it, writes it atomically and archives the one it replaces.
 * The node is always named: a release machine that is also the node names the alias it reaches
 * itself by, and nothing defaults to this machine.
 */
export async function runBindCommand(input: {
  project: RepositoryReleaseProject;
  args: readonly string[];
  context: ReleaseNodeBindingContext;
  write: (line: string) => void;
}): Promise<number> {
  const identity = deploymentIdentityOf(input.project);
  const json = input.args.includes('--json');
  const filteredArgs = input.args.filter((arg) => arg !== '--json');
  const [environment, flag, node, ...extra] = filteredArgs;
  if (!environment || flag !== '--node' || !node || extra.length > 0) {
    input.write(`→ bind: usage: ${deploymentBindCommand(identity.environment)}`);
    return 2;
  }
  if (environment !== identity.environment)
    throw new ReleaseNodeBindingRefusal(
      'deployment-binding-environment-undeclared',
      `${identity.projectId} releases the environment ${identity.environment}, not ${environment}: ${deploymentBindCommand(identity.environment)}`,
    );
  const binding = {
    schema: 'deployment-binding/v1',
    project: identity.projectId,
    environment,
    node,
  };
  const text = `${JSON.stringify(binding, null, 2)}\n`;
  const name = deploymentBindingRelativePath({
    project: identity.projectId,
    environment,
  });
  const verdict = judgeDeploymentBindingText(text, name);
  const configDir = nodePolicyDirectory(input.context.targetRoot);
  if (verdict.verdict === 'refused') {
    const refusedLines = [
      verdict.said,
      `deployment-binding-refused: nothing was written to ${configDir}`,
    ];
    if (json) {
      const payload: DevkitBindOutput = DevkitBindOutputSchema.parse({
        schema: 'devkit-bind/v1',
        status: 'refused',
        projectId: identity.projectId,
        environment,
        node,
        file: path.join(configDir, name),
        lines: refusedLines,
      });
      input.write(JSON.stringify(payload, null, 2));
    } else {
      for (const line of refusedLines) input.write(`→ bind: ${line}`);
    }
    return 1;
  }
  // load-on-demand: `bind` alone writes a file of the node's policy.
  const { installNodeFile, NODE_FILE_HISTORY_DIRECTORY } = await loadOnDemand(
    () => import('../node/policy/install-file.ts'),
  );
  const lines = await installNodeFile(
    { name, text },
    configDir,
    historyDirectory(input.context, NODE_FILE_HISTORY_DIRECTORY),
    (input.context.now ?? (() => new Date()))(),
    'devkit bind',
  );
  const outputLines = [`${name}: ${verdict.said}`, ...lines];
  if (json) {
    input.write(
      JSON.stringify(
        DevkitBindOutputSchema.parse({
          schema: 'devkit-bind/v1',
          status: 'bound',
          projectId: identity.projectId,
          environment,
          node,
          file: path.join(configDir, name),
          lines: outputLines,
        }),
        null,
        2,
      ),
    );
  } else {
    for (const line of outputLines) input.write(`→ bind: ${line}`);
  }
  return 0;
}
