import { z } from 'zod';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

/**
 * What a build is allowed to depend on, and what happens to a dependency nobody
 * declared.
 *
 * The rule this file exists to enforce is simple and was previously only a
 * sentence: an undeclared input is a refusal, not a silent dependency. The only
 * way to make that true is to *deny the input and let the build fail* — a list
 * of promises proves nothing, because a build that quietly reaches the network
 * looks exactly like one that does not until the day the network is gone.
 *
 * So the vocabulary here contains exactly the bounds this program can actually
 * impose. `environment` is imposed by giving the build declared names and
 * nothing else; `network` by running it in a network namespace that has no
 * route out. Clock, toolchain and the rest of the filesystem are *not* in the
 * vocabulary, and that is deliberate: a project cannot declare a bound we would
 * not keep, so it cannot come to rely on one. They stay named in
 * `BUILD_UNBOUNDED`, where a reader meets them as facts rather than promises.
 */
export const BuildBoundSchema = z.enum(['environment', 'network']);
export type BuildBound = z.infer<typeof BuildBoundSchema>;

/** Everything a hermetic project may ask for, in the order a verdict prints them. */
export const BUILD_BOUND_VOCABULARY: readonly BuildBound[] = ['environment', 'network'];

/**
 * What a hermetic project gets when it declares nothing.
 *
 * The environment only. Imposing the network bound on a project that never
 * asked for it would be the mirror of the defect this file exists to remove —
 * changing what a build may do without the build saying so — and a bound
 * arriving by upgrade breaks the builds that quietly relied on the network
 * while telling them nothing about why. A project that wants it names it, and
 * a project that does not gets the network printed as unbounded in its own
 * verdict: stated in the open, not assumed in either direction.
 */
export const DEFAULT_HERMETIC_BUILD_BOUNDS: readonly BuildBound[] = ['environment'];

/** How each bound is imposed, so a refusal can say what was attempted. */
const BUILD_BOUND_ENFORCEMENT: Readonly<Record<BuildBound, string>> = {
  environment: 'the build process receives declared names and nothing else',
  network: 'the build process runs in a network namespace with no route out',
};

/** What an unbounded class means for the bytes, printed beside the verdict. */
const BUILD_BOUND_ABSENCE: Readonly<Record<BuildBound, string>> = {
  environment: 'ambient environment variables the build may read',
  network: 'network access during the build',
};

interface BuildBoundProbe {
  /** Whether this node can deny the build a network, without privileges. */
  networkDenial(): Promise<boolean>;
}

/**
 * The command prefix that removes the network.
 *
 * `--user --map-root-user` is what makes it available to an unprivileged
 * release: creating a network namespace needs `CAP_NET_ADMIN` in *some* user
 * namespace, and an unprivileged user namespace grants it there.
 */
export const NETWORK_DENIAL_COMMAND: readonly string[] = [
  'unshare',
  '--user',
  '--map-root-user',
  '--net',
  '--',
];

export function createDefaultBuildBoundProbe(): BuildBoundProbe {
  return {
    async networkDenial() {
      // tolerates: a probe command that cannot run; the bound is then reported as not granted, which is the refusing answer.
      const outcome = await runStageCommand({
        command: NETWORK_DENIAL_COMMAND[0] ?? 'unshare',
        args: [...NETWORK_DENIAL_COMMAND.slice(1), 'true'],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      }).catch(() => null);
      return outcome?.exitCode === 0;
    },
  };
}

export type BuildBoundResolution =
  | {
      status: 'bounded';
      bounds: readonly BuildBound[];
      /** Command prefix the build runs behind; empty when nothing needs wrapping. */
      wrapper: readonly string[];
    }
  | {
      status: 'refused';
      reason: 'build-bound-unenforceable';
      bound: BuildBound;
      detail: string;
    };

/**
 * Decide what this node can impose, and refuse rather than degrade.
 *
 * A node that cannot deny the network does not quietly build with one: that
 * would produce bytes whose evidence claims a bound nobody held, which is the
 * exact shape of defect this whole area exists to remove. The refusal names the
 * bound, so the operator can either install the missing capability or narrow
 * the declaration on purpose.
 */
export async function resolveBuildBounds(input: {
  bounds: readonly BuildBound[];
  probe?: BuildBoundProbe;
}): Promise<BuildBoundResolution> {
  const bounds = [...new Set(input.bounds)].sort();
  if (!bounds.includes('network')) {
    return { status: 'bounded', bounds, wrapper: [] };
  }
  const probe = input.probe ?? createDefaultBuildBoundProbe();
  if (!(await probe.networkDenial())) {
    return {
      status: 'refused',
      reason: 'build-bound-unenforceable',
      bound: 'network',
      detail: `This node cannot run ${NETWORK_DENIAL_COMMAND.join(' ')}: ${BUILD_BOUND_ENFORCEMENT.network} is unavailable here, and building anyway would record a bound nobody held.`,
    };
  }
  return { status: 'bounded', bounds, wrapper: NETWORK_DENIAL_COMMAND };
}

/** Run a build command behind the resolved bounds. */
export function boundedBuildCommand(input: {
  wrapper: readonly string[];
  command: string;
  args: readonly string[];
}): { command: string; args: string[] } {
  const head = input.wrapper[0];
  if (head === undefined) return { command: input.command, args: [...input.args] };
  return {
    command: head,
    args: [...input.wrapper.slice(1), input.command, ...input.args],
  };
}

/** The classes a hermetic verdict must still print as unbounded for this project. */
export function unboundedBuildClasses(bounds: readonly BuildBound[]): readonly string[] {
  return BUILD_BOUND_VOCABULARY.filter((bound) => !bounds.includes(bound)).map(
    (bound) => BUILD_BOUND_ABSENCE[bound],
  );
}

export function describeBuildBoundResolution(resolution: BuildBoundResolution): string {
  if (resolution.status === 'refused') {
    return `${resolution.reason}: ${resolution.bound} — ${resolution.detail}`;
  }
  return resolution.bounds.length === 0
    ? 'no build bound declared'
    : resolution.bounds
        .map((bound) => `${bound}: ${BUILD_BOUND_ENFORCEMENT[bound]}`)
        .join('; ');
}
