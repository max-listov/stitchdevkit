import type { DeploymentProfile } from '../contract/observation.ts';
import type { ProjectRunDeclaration } from '../contract/project-run.ts';

/*
 * Production, development and a gate run are the same thing, three ways.
 *
 * Two facts forced this together. The development half of the vision belonged
 * to nobody — no code and no document mentioned hot reload, watch or a dev
 * server, so "the node lets you develop here" was a sentence with no owner. And
 * parallel runs saw each other: two runs on one machine shared fixed ports, one
 * supervisor daemon and one database, so a lane answered for a project that was
 * not the one being asked about. Not a crash — a quietly wrong answer from
 * somebody else's process, which is the expensive kind.
 *
 * One launcher, owned by the node, and three profiles of one deployment. Not a
 * new mechanism: the deployment object, the locator and the reservations already
 * exist, and this is a property of them. Dev/prod parity is by construction
 * rather than by discipline, because the thing doing the launching is the same
 * thing in both cases.
 */

/**
 * How long a preview holds its bindings before the node takes them back.
 *
 * A gate run that dies without cleaning up must not keep a port: the next run
 * would find the range shorter for no reason anybody can see. Long enough for a
 * slow full run, short enough that a leak is measured in hours rather than in
 * whoever notices first.
 */
export const DEFAULT_PREVIEW_TTL_MS = 3 * 60 * 60 * 1_000;

/*
 * `project.deployment` is the only declaration of profile, TTL and run
 * commands. The resolver consumes that shape directly so a supervisor cannot
 * acquire a second, private answer about what development starts.
 */

/** How a deployment of this profile starts, resolved once for every caller. */
interface DeploymentStart {
  executable: string;
  args: readonly string[];
  /** True when the node runs a declared command instead of the built bytes. */
  declaredCommand: boolean;
}

/**
 * What a deployment actually launches.
 *
 * Production and preview run the bytes that were built and proven, from inside
 * the immutable release. Development runs the command the repository declared,
 * and a development deployment that declared none is refused rather than
 * quietly started from the built entry point — dev and production diverging by
 * omission is the exact thing profiles exist to prevent, and a silent fallback
 * would reintroduce it while looking like a convenience.
 *
 * One function, so a supervisor never decides this for itself. Two supervisors
 * each answering it separately is how the same deployment comes to start two
 * different ways depending on which adapter owns it.
 */
export function resolveDeploymentStart(input: {
  profile: DeploymentProfile;
  /** The built entry point, already resolved against the release root. */
  entrypoint: string;
  args?: readonly string[] | undefined;
  run?: ProjectRunDeclaration | undefined;
  /** Named in the refusal, so an operator knows which deployment is meant. */
  deploymentId?: string | undefined;
}): DeploymentStart {
  if (input.profile !== 'development') {
    return {
      executable: input.entrypoint,
      args: input.args ?? [],
      declaredCommand: false,
    };
  }
  if (!input.run) {
    throw new Error(
      `deployment-development-command-undeclared: ${input.deploymentId ?? 'this deployment'} is a development deployment and declares no command to run; starting it from the built entry point instead would be dev and production diverging by omission`,
    );
  }
  const command = input.run.commands.find(
    (candidate) => candidate.id === input.run?.primaryCommandId,
  );
  if (!command) {
    throw new Error('deployment-development-primary-command-unresolved');
  }
  return {
    executable: command.executable,
    args: command.args,
    declaredCommand: true,
  };
}

/**
 * The same answer, from a project — which is what every caller actually holds.
 *
 * A supervisor has the project and the process; it does not have a profile and
 * a development command lying around separately. Resolving here means the two
 * supervisors cannot drift, and a project that declares no deployment is
 * production, which is what every project written before profiles meant.
 */
export function resolveProjectDeploymentStart(input: {
  project: {
    deployment?:
      | {
          deploymentId: string;
          profile?: DeploymentProfile | undefined;
          run?: ProjectRunDeclaration | undefined;
        }
      | undefined;
  };
  entrypoint: string;
  args?: readonly string[] | undefined;
}): DeploymentStart {
  const deployment = input.project.deployment;
  return resolveDeploymentStart({
    profile: deployment?.profile ?? 'production',
    entrypoint: input.entrypoint,
    ...(input.args ? { args: input.args } : {}),
    ...(deployment?.run ? { run: deployment.run } : {}),
    ...(deployment?.deploymentId ? { deploymentId: deployment.deploymentId } : {}),
  });
}
