import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { ActorSchema, parseActorSpec } from '../../../src/actor.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { ReleaseOperatorTimingSchema } from '../../../src/release-observability.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { PortVariableKeySchema } from '../contract/port-variable.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ReleaseProjectSchema } from '../contract/project-validation.ts';
import { DeploymentInstallApprovalSchema } from '../deployment/install-contract.ts';
import { PortRangeSchema } from '../deployment/reservation-contract.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';
import {
  isReleaseLifecycleNotifier,
  type ReleaseLifecycleNotifier,
} from '../release/lifecycle-notification.ts';
import { ReleaseLifecycleTopicSchema } from '../release/lifecycle-topic.ts';
import { releaseProbeDependencyClosure } from '../release/probe-selection.ts';
import { ReleaseCommandSchema } from './release-command-name.ts';
import { TransportGateEvidenceSchema } from './schema-core.ts';

export const ReleaseOptionsSchema = z
  .object({
    command: ReleaseCommandSchema,
    sha: GitShaSchema,
    project: ReleaseProjectSchema,
    sourceBundle: absolutePath('source bundle path must be absolute').optional(),
    expectedCurrent: GitShaSchema.optional(),
    /* Trusted history equivalent of the exact runtime SHA, after an explicit re-anchor. */
    lineageAnchor: GitShaSchema.optional(),
    candidateDigest: Sha256HexSchema.optional(),
    runnerSha256: Sha256HexSchema.optional(),
    transportRunId: z.string().min(1).optional(),
    /** Operator correlation only; lifecycle decisions must not branch on it. */
    invocationId: ReleaseInvocationIdSchema.optional(),
    /** Checksummed human-authored or auto-collected purpose/work references for this exact invocation. */
    releaseIntent: ReleaseIntentDeclarationSchema.optional(),
    /** Who initiated this release invocation, when supplied by the operator or resolved from environment. */
    actor: ActorSchema.optional(),
    /** Single-host operator pre-launch timing passed from the operator transport to the node. */
    operatorTiming: ReleaseOperatorTimingSchema.optional(),
    gateEvidence: TransportGateEvidenceSchema.optional(),
    plan: ComponentReleasePlanSchema.optional(),
    publication: RevisionPublicationReceiptContextSchema.optional(),
    /* Set for a dirty-tree snapshot release: the branch HEAD it was taken over. */
    snapshotBase: GitShaSchema.nullable().default(null),
    /* First parent continuing trusted production history for a snapshot. */
    snapshotParent: GitShaSchema.nullable().default(null),
    rollbackProcesses: z
      .array(z.string().min(1))
      .min(1)
      .superRefine((values, context) => {
        const canonical = [...new Set(values)].sort();
        if (
          canonical.length !== values.length ||
          canonical.some((value, index) => value !== values[index])
        ) {
          context.addIssue({
            code: 'custom',
            message: 'rollback processes must be unique and canonically sorted',
          });
        }
      })
      .optional(),
    processMode: z.enum(['supervisor', 'filesystem']).default('supervisor'),
    /**
     * Who runs the public probes of this release. `deferred` is a rollback whose caller verifies the
     * restored release itself, under the operator's attempt, with the same declaration: the
     * activation proves the processes serve and leaves the public phase to it, so a probe runs once
     * and never before the attempt the operator watches and cancels exists.
     */
    publicVerification: z.enum(['run', 'deferred']).default('run'),
    /**
     * The node's own state root, where roots and ports are filed.
     *
     * Given one, the node issues what the project did not declare and refuses a
     * root another deployment owns. Given none, a project must bring its own root:
     * there is no registry to own anything in, and pretending otherwise would be
     * the same claim-without-mechanism this exists to remove.
     */
    /**
     * A prepared artifact to adopt instead of building.
     *
     * Given one, the candidate takes its declared outputs from bytes that were
     * already built and already checked, and runs no gate and no build. That is
     * the whole point: the gates that ran are the gates that cover what serves.
     */
    releaseArtifact: absolutePath('release artifact path must be absolute').optional(),
    /** Exact publication already confirmed by the first-install operator. */
    deploymentInstall: DeploymentInstallApprovalSchema.optional(),
    nodeStateRoot: absolutePath('node state root must be absolute').optional(),
    /**
     * Where this node keeps its release-observation lane.
     *
     * Given rather than discovered, and with no default: a release that finds
     * the node's lane by convention writes into whatever machine it happens to
     * run on, which is how a test once filed a fixture into a real node's
     * registry. The CLI resolves it from the profile of the node it is running
     * on; the engine only uses what it was handed. Absent means this invocation
     * registers no observation source, which is the correct answer for a run
     * that is not a node's.
     */
    nodeObservationStateRoot: absolutePath(
      'node observation state root must be absolute',
    ).optional(),
    /**
     * The topic this node offers subscribers of the run's lifecycle.
     *
     * A name and nothing more, for the same reason the observation state root
     * is given rather than discovered: the bus belongs to the node, and a
     * package that picked the topic would be naming somebody else's namespace.
     * Absent means this invocation publishes nothing, which is correct for a
     * run that is not a node's.
     */
    lifecycleTopic: ReleaseLifecycleTopicSchema.optional(),
    /**
     * Where a published transition is handed to, in this process.
     *
     * Not a path and not a URL: the transport is the node's, and binding one
     * here would make every consumer of this engine depend on a bus it may not
     * run. The node's runner supplies the function; the engine only calls it,
     * bounded and fail-open. The same shape the node's own observation lane
     * already uses for its change notification.
     */
    lifecycleNotifier: z
      .custom<ReleaseLifecycleNotifier>(isReleaseLifecycleNotifier, {
        error: 'lifecycle notifier must be a function',
      })
      .optional(),
    /**
     * The node profile that says what this node owns of the nginx tree.
     *
     * `nodeStateRoot` already lets a release be told where the node files its
     * ownership; the profile that says what that ownership *is* was reachable
     * only at the installed path. So a node staged under a root — the thing
     * `DEVKIT_NODE_ROOT` exists for — had its routes read from a different
     * node's profile, or from none. Absent, the installed profile is read
     * exactly as before.
     */
    nodeProfileFile: absolutePath('node profile file must be absolute').optional(),
    /**
     * The ports this node reserved for this deployment, by declared name.
     *
     * Filled by `runRelease` from the node binding and by nothing else: there is
     * no flag for it, because a port an operator typed is not a port the
     * registry owns. An empty map is the honest state of a release on a node
     * with no state root — it issued nothing, so it supplies nothing.
     */
    nodeIssuedPorts: z
      .record(PortVariableKeySchema, z.string().regex(/^[1-9][0-9]{0,4}$/))
      .default({}),
    /**
     * The standby ports this node reserved beside them for roles served through its traffic
     * switch, keyed by the name of the port each stands in for; filled from the node binding
     * like the ports themselves.
     */
    nodeIssuedStandbyPorts: z
      .record(PortVariableKeySchema, z.string().regex(/^[1-9][0-9]{0,4}$/))
      .default({}),
    /**
     * The database this node issued this deployment, by declared name.
     *
     * Filled by `runRelease` from the node binding and by nothing else, exactly
     * like the ports: a connection string an operator typed is not a database
     * the node owns and will drop again.
     */
    nodeIssuedDatabase: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().min(1))
      .default({}),
    /**
     * Where this node puts a deployment whose root it has to issue.
     *
     * The default lived in the code as the only possible answer, which made one
     * machine's filesystem layout a fact of the release engine. A node says
     * where its own runtime lives; a node that says nothing gets the
     * conventional place.
     */
    nodeRuntimeBase: absolutePath('node runtime base must be absolute').optional(),
    /** The range this node issues ports from (`<from>-<to>` on the command line), from its profile. */
    nodePortRange: z
      .union([
        PortRangeSchema,
        z
          .string()
          .regex(/^\d+-\d+$/)
          .transform((value, context) => {
            const [from, to] = value.split('-').map(Number);
            const parsed = PortRangeSchema.safeParse({ from, to });
            if (parsed.success) return parsed.data;
            context.addIssue({
              code: 'custom',
              message: 'node port range is <from>-<to>',
            });
            return z.NEVER;
          }),
      ])
      .optional(),
    /**
     * Where this node keeps the data snapshots a build is allowed to read.
     *
     * One directory per declared id, and nothing else: the repository names the
     * data it consumes, the node materializes exactly those names here, and the
     * build reaches nothing outside. A snapshot present here that the repository
     * does not declare is refused rather than passed along, because an artifact
     * built from bytes no declaration names is precisely what pinning exists to
     * prevent.
     */
    buildDataRoot: absolutePath('build data root must be absolute').optional(),
  })
  .superRefine((options, ctx) => {
    const install = options.deploymentInstall;
    if (
      install &&
      (options.command !== 'auto' ||
        !options.releaseArtifact ||
        !options.nodeStateRoot ||
        !options.project.productRelease ||
        options.snapshotBase !== null ||
        options.sourceBundle !== undefined ||
        install.publication.release.identity.sha !== options.sha ||
        install.plan.release.sha !== options.sha ||
        !options.plan ||
        canonicalDigest(options.plan) !==
          canonicalDigest(install.plan.actions.releasePlan))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['deploymentInstall'],
        message:
          'first installation requires exact committed source, a portable artifact and a node',
      });
    if ((options.snapshotBase === null) !== (options.snapshotParent === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['snapshotParent'],
        message: 'snapshot base and snapshot parent must be provided together',
      });
    }
    if (options.command === 'rollback' && !options.expectedCurrent) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedCurrent'],
        message: 'rollback requires --expected-current',
      });
    }
    if (options.command !== 'rollback' && options.publicVerification === 'deferred') {
      ctx.addIssue({
        code: 'custom',
        path: ['publicVerification'],
        message: 'only a rollback leaves its public verification to its caller',
      });
    }
    if (options.command === 'rollback' && options.sourceBundle) {
      ctx.addIssue({
        code: 'custom',
        path: ['sourceBundle'],
        message: 'rollback uses an already prepared retained release',
      });
    }
    if (options.command !== 'rollback' && options.rollbackProcesses) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollbackProcesses'],
        message: 'rollback process selection is only valid for rollback',
      });
    }
    if (options.rollbackProcesses) {
      const knownProcesses = new Set(
        options.project.processes.map((process) => process.name),
      );
      for (const process of options.rollbackProcesses) {
        if (!knownProcesses.has(process)) {
          ctx.addIssue({
            code: 'custom',
            path: ['rollbackProcesses'],
            message: `unknown rollback process: ${process}`,
          });
        }
      }
    }
    if (
      ['auto', 'bootstrap', 'rehearse', 'deploy'].includes(options.command) &&
      !options.plan
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['plan'],
        message: `${options.command} requires a component release plan`,
      });
    }
    if (options.plan) {
      try {
        const closure = releaseProbeDependencyClosure(
          options.plan.probes,
          options.project.probes,
        );
        for (const id of closure) {
          if (!options.plan.probes.includes(id))
            ctx.addIssue({
              code: 'custom',
              path: ['plan', 'probes'],
              message: `Selected probe dependency is missing: ${id}`,
            });
        }
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['plan', 'probes'],
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (
        options.plan.targetBindingStrategy !==
        options.project.processActivation.targetBindingStrategy
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['plan', 'targetBindingStrategy'],
          message: 'plan target-binding strategy differs from project declaration',
        });
      }
      const outputEntries: Array<[string, string[]]> = options.project.processes
        .filter(
          (process) =>
            !options.plan?.disabledProcesses?.includes(process.name) ||
            options.plan.processOutputs[process.name] !== undefined,
        )
        .map((process) => [
          process.name,
          options.plan?.disabledProcesses?.includes(process.name)
            ? (options.plan.processOutputs[process.name] ?? [])
            : [...process.outputs].sort(),
        ]);
      for (const name of options.plan.disabledProcesses ?? [])
        if (
          !options.project.processes.some((one) => one.name === name) ||
          options.plan.processes.includes(name)
        )
          ctx.addIssue({
            code: 'custom',
            path: ['plan', 'disabledProcesses'],
            message: `Invalid disabled process: ${name}`,
          });
      outputEntries.sort(([left], [right]) => left.localeCompare(right));
      const declared = Object.fromEntries(outputEntries);
      const provided = Object.fromEntries(
        Object.entries(options.plan.processOutputs).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      );
      if (JSON.stringify(provided) !== JSON.stringify(declared)) {
        ctx.addIssue({
          code: 'custom',
          path: ['plan', 'processOutputs'],
          message: 'plan process outputs differ from project process declarations',
        });
      }
    }
  });

export type ReleaseOptions = z.infer<typeof ReleaseOptionsSchema>;

/** Git synchronization has no runtime binding and never writes node registries. */
export type ReleaseSourceInput = Pick<
  ReleaseOptions,
  'project' | 'sha' | 'sourceBundle' | 'snapshotBase' | 'snapshotParent'
>;
const flagNames = new Map([
  ['--sha', 'sha'],
  ['--source-bundle', 'sourceBundle'],
  ['--release-artifact', 'releaseArtifact'],
  ['--node-runtime-base', 'nodeRuntimeBase'],
  ['--node-port-range', 'nodePortRange'],
  ['--node-state-root', 'nodeStateRoot'],
  ['--node-profile-file', 'nodeProfileFile'],
  ['--node-observation-state-root', 'nodeObservationStateRoot'],
  ['--lifecycle-topic', 'lifecycleTopic'],
  ['--build-data-root', 'buildDataRoot'],
  ['--expected-current', 'expectedCurrent'],
  ['--lineage-anchor', 'lineageAnchor'],
  ['--process-mode', 'processMode'],
  ['--public-verification', 'publicVerification'],
  ['--candidate-digest', 'candidateDigest'],
  ['--runner-sha256', 'runnerSha256'],
  ['--transport-run-id', 'transportRunId'],
  ['--invocation-id', 'invocationId'],
  ['--release-intent', 'releaseIntent'],
  ['--actor', 'actor'],
  ['--operator-timing', 'operatorTiming'],
  ['--gate-evidence', 'gateEvidence'],
  ['--plan', 'plan'],
  ['--publication', 'publication'],
  ['--snapshot-base', 'snapshotBase'],
  ['--snapshot-parent', 'snapshotParent'],
]);

const jsonFlagKeys = new Set([
  'plan',
  'gateEvidence',
  'publication',
  'releaseIntent',
  'operatorTiming',
]);

/**
 * The same JSON options read from a file. A Linux argument is bounded at 128 KiB
 * (`MAX_ARG_STRLEN`), and a plan of a large component graph is larger: passed as a value it
 * stops the launcher with `Argument list too long` before the engine starts.
 */
const jsonFileFlags = new Map([
  ['--plan-file', 'plan'],
  ['--gate-evidence-file', 'gateEvidence'],
  ['--publication-file', 'publication'],
  ['--release-intent-file', 'releaseIntent'],
  ['--actor-file', 'actor'],
  ['--operator-timing-file', 'operatorTiming'],
  ['--deployment-install-file', 'deploymentInstall'],
]);

export function parseReleaseOptions(
  argv: string[],
  project: ReleaseProject,
): ReleaseOptions {
  const [command, ...tokens] = argv;
  const raw: Record<string, unknown> = { command, project };

  for (let index = 0; index < tokens.length; index += 2) {
    const flag = tokens[index];
    const value = tokens[index + 1];
    if (!flag || !value) throw new Error(`Release option requires a value: ${flag}`);
    const fileKey = jsonFileFlags.get(flag);
    if (fileKey) {
      raw[fileKey] = JSON.parse(readFileSync(value, 'utf8'));
      continue;
    }
    const key = flagNames.get(flag);
    if (!key) throw new Error(`Unknown release option: ${flag}`);
    raw[key] =
      key === 'actor'
        ? parseActorSpec(value)
        : jsonFlagKeys.has(key)
          ? JSON.parse(value)
          : value;
  }

  if (raw.deploymentInstall) {
    if (raw.plan)
      throw new Error('the installation approval carries its own release plan');
    const approved = DeploymentInstallApprovalSchema.parse(raw.deploymentInstall);
    raw.plan = approved.plan.actions.releasePlan;
    raw.deploymentInstall = approved;
  }
  return ReleaseOptionsSchema.parse(raw);
}
