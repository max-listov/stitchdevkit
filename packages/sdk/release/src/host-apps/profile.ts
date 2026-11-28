import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { ConsumerUpdateIssuerProfileSchema } from '../consumer-update/issuer-contract.ts';
import { NodeDirectoryGrantsSchema } from '../contract/node-directories.ts';
import { NodeSocketGrantsSchema } from '../contract/node-sockets.ts';
import { NodeRouteLoggingOwnershipSchema } from '../contract/route-logging.ts';
import { DeclaredNodeJobSchema } from '../node/job/node-job-contract.ts';
import { NodeObservationServiceSchema } from '../node/observation/declaration.ts';
import { NodeRouteDomainPolicySchema } from '../node/route/domain-policy.ts';
import { WireServicesProfileSchema } from '../node/service/wire-service-policy.ts';
import { NodeUpdateSourceSchema } from '../node/update/contract.ts';
import {
  ReleaseLifecycleTopicSchema,
  ReleaseLifecycleTransportSchema,
} from '../release/lifecycle-notification.ts';
import { RuntimeInventoryPolicySchema } from '../runtime/owner/installation-contract.ts';
import { RuntimeOwnerServiceSchema } from '../runtime/owner/owner-declaration.ts';
import { RetainedNodeSurfacesSchema } from './generations.ts';
import { Pm2ManagerScopeSchema } from './pm2/scope.ts';
import { resolveHostAppsProfileFile } from './profile-location.ts';

export const RouteExposureAddressesSchema = z.strictObject({
  public: z.string().min(1).optional(),
  tailnet: z.string().min(1).optional(),
  localhost: z.string().min(1).optional(),
});

/** The two supervisors a node can have, named for what they are. */
const NodeSupervisorSchema = z.enum(['systemd', 'pm2']);

export const HostAppsProfileSchema = z
  .strictObject({
    schema: z.literal('host-apps-profile/v1'),
    surfaceUpdateSource: NodeUpdateSourceSchema.optional(),
    inventory: RuntimeInventoryPolicySchema.optional(),
    /**
     * What this node *is*: which adapter supervises the deployments it owns.
     * It no longer decides what the node may observe — see `adapters`.
     */
    mode: NodeSupervisorSchema,
    /**
     * What this node *can do*. A systemd node that also hosts deployments
     * under PM2 lists both, so "we do not touch what already runs under PM2"
     * stops meaning "this program does not work on that machine".
     * Historical profiles carry only their mode, and read as exactly that.
     */
    adapters: z.array(NodeSupervisorSchema).min(1).optional(),
    /*
     * Deliberately looser than `ReleaseNodeIdSchema`, and only for reading: a
     * profile written before the identity contract existed must stay readable,
     * or an upgrade turns a working node into an unparseable one. The canonical
     * constraint is enforced where the id becomes the key of what the node owns
     * — at assignment, and at the installer's own front door.
     */
    nodeId: z.string().regex(/^[A-Za-z0-9._-]+$/),
    /**
     * The name this node currently answers to, when the operator is renaming it.
     *
     * The identity is assigned once on purpose, so an install whose profile names
     * a different node is refused — and that refusal is what an operator who
     * renamed a machine and edited this file walked into: the node kept working
     * and stopped being able to install anything, including the release that
     * would have carried the fix. Naming the old identity here is the consent
     * that was missing. It is not a second source of the name: the new name is
     * `nodeId`, this field only says which name is being left behind, and an
     * install whose node answers to neither refuses with both names.
     */
    renameNodeFrom: z
      .string()
      .regex(/^[A-Za-z0-9._-]+$/)
      .optional(),
    environment: z.string().regex(/^[a-z0-9-]+$/),
    stateRoot: absolutePath('host apps state root must be absolute'),
    /**
     * Where PM2 lives on this node, when it is not on the bounded system path.
     *
     * A node whose PM2 comes from a version manager was previously unobservable
     * — the operator resolved a bare name against `/usr/bin` and friends, found
     * nothing, and reported `unavailable` about processes that were running.
     * The node says where its own supervisor is; nothing is guessed.
     */
    /**
     * How long this node holds a freed port before issuing it again.
     *
     * Declared here because the answer depends on the caches in front of this
     * machine, and a number compiled into generic code is a guess about
     * somebody else's network. Installation copies it into the node's
     * reservation registry, where the issuer reads it.
     */
    portQuarantineMs: z
      .number()
      .int()
      .nonnegative()
      .max(30 * 24 * 60 * 60 * 1_000)
      .optional(),
    pm2Command: absolutePath('pm2 command must be an absolute path').optional(),
    /**
     * The PM2 homes and launchd domains this node may enumerate.
     *
     * Node policy, on the same border as the run envelope and the port quarantine:
     * a repository cannot know which PM2 homes exist on the machine it lands on,
     * and neither can this package. Both managers keep a separate world per scope —
     * PM2 per `PM2_HOME`, launchd per domain — so a listing without a declared
     * scope either guesses one or answers about the caller's own, and «the caller's
     * own» reported as «the node's» is the empty-list lie with extra steps.
     *
     * A node that declares neither still observes, starts and stops every declared
     * target: only the question «what is running here that nobody declared» goes
     * unanswered, and the driver says exactly that by name.
     */
    /**
     * The long work this node may be asked to run, by name.
     *
     * Node policy in the strongest sense: this is the whole of what «rights fixed by
     * a declaration rather than by a string from the caller» means. A caller names
     * one of these and supplies the parameters the declaration asks for; there is no
     * field anywhere in the contract that could carry a command, and the branch that
     * would have been «run whatever I was given» is the one that refuses by name.
     *
     * A node declaring none runs none, and its job catalog is empty. That is the
     * right default: the code existing is not authority.
     */
    jobs: z.array(DeclaredNodeJobSchema).max(32).optional(),
    observedScopes: z
      .strictObject({
        pm2: z.array(Pm2ManagerScopeSchema).min(1).max(8).optional(),
        launchd: z
          .array(
            z.strictObject({
              domain: z.enum(['system', 'user', 'gui']),
              osUid: z.number().int().nonnegative().nullable(),
            }),
          )
          .min(1)
          .max(8)
          .optional(),
      })
      .optional(),
    /**
     * Network addresses and optional nginx write ownership are separate facts.
     * `exposureAddresses` lets runtime endpoints and routes resolve a declared
     * exposure class. Generation needs an include root and one explicit
     * deployment/domain policy; neither addresses, certificates nor log ownership grant it.
     */
    routes: z
      .strictObject({
        logging: NodeRouteLoggingOwnershipSchema.optional(),
        /** Explicit generation grants for exact deployments and domains; absent or empty grants none. */
        domainPolicies: z.array(NodeRouteDomainPolicySchema).optional(),
        includeRoot: absolutePath('route include root must be absolute').optional(),
        exposureAddresses: RouteExposureAddressesSchema,
        /**
         * The roots under which this node accepts certificate and key paths.
         * `external` still names the renewer's own path, but not any path on the
         * machine — and a node that declared none accepts none.
         */
        credentialRoots: z
          .array(absolutePath('credential root must be absolute'))
          .default([]),
        /**
         * Where nginx lives on this node, when it is not on the bounded system path.
         *
         * The same answer PM2 already gets one line above, for the same reason:
         * a node staged under a root, or one whose nginx comes from a package
         * that does not install into `/usr/sbin`, had no way to say so — the
         * driver resolved a bare name against the bounded system path and a
         * release could not install a route it was otherwise entitled to.
         * Absolute, and read from a root-owned profile, so this widens no trust
         * boundary the bare name did not already have.
         */
        executable: absolutePath('nginx executable must be absolute').optional(),
      })
      .optional(),
    /**
     * Node-owned sockets this machine offers managed applications, by capability.
     *
     * The node names the path because the socket is the node's; a project names
     * only the capability. Without this, a managed unit's sandbox blocks every
     * node socket and the declaration has no way to ask — which is how an
     * application that published product metrics under PM2 went silent the day
     * it became a managed unit.
     */
    sockets: NodeSocketGrantsSchema.optional(),
    /** Removed in 0.239.1; the installer drops it once, a reader refuses it by name. */
    nodeWorkerCaller: z
      .undefined({
        error:
          'nodeWorkerCaller was removed in 0.239.1 with the node-worker-caller capability. Run devkit update, which drops the section once and keeps a copy of the profile as <profile>.node-worker-caller, or delete the section.',
      })
      .optional(),
    /** Node-owned directories this machine lets managed applications write, by capability. */
    directories: NodeDirectoryGrantsSchema.optional(),
    /**
     * The topic this node publishes release lifecycle transitions on.
     *
     * Declared here so a subscriber can subscribe without knowing anything
     * about how a release is run, and so the name stays the node's: the bus is
     * the node's, and a topic chosen inside a shipped package would be this
     * package naming somebody else's namespace. A profile that declares none
     * publishes none, which is what every profile written before this field
     * says and what a node without a bus means.
     */
    releaseLifecycleTopic: ReleaseLifecycleTopicSchema.optional(),
    /**
     * The root-owned transport bound to the declared lifecycle topic.
     *
     * A topic without this field is intentionally only declared: discovery
     * reports `not-configured` and the runner keeps durable cursor replay as
     * the delivery path. The executable is never selected by a deployment.
     */
    releaseLifecycleTransport: ReleaseLifecycleTransportSchema.optional(),
    /**
     * How many compiled node surfaces this machine keeps.
     *
     * Node policy for the same reason the port quarantine and the run envelope
     * are: a package cannot know how much room the machine it installs onto has
     * to spare. A profile that declares none gets the default, which is what
     * every profile written before this field means.
     */
    retainedNodeSurfaces: RetainedNodeSurfacesSchema.optional(),
    /**
     * How this node declares its observation service on the wire, and who may
     * call it.
     *
     * The service used to exist only as a binding the wire owner wrote into
     * every node's configuration by hand, with the callers in a fleet manifest;
     * a node now declares its own, and the fleet grants nothing but the name
     * prefix. That moves the declaration to the side that knows the answer, and
     * it moves the caller list out of this repository, where a fleet node id has
     * no business being. A profile that declares none is a node that publishes
     * no service file — installation still writes the descriptor, and any
     * binding the wire owner maintains keeps working.
     */
    observationService: NodeObservationServiceSchema.optional(),
    /**
     * The services applications and stands on this node declare on the wire, and who may call them.
     * Absent admits none: an application cannot name its own callers.
     */
    wireServices: WireServicesProfileSchema.optional(),
    /** Scoped callers of the resident runtime owner; absent publishes no mutable service. */
    runtimeOwnerService: RuntimeOwnerServiceSchema.optional(),
    consumerUpdateIssuer: ConsumerUpdateIssuerProfileSchema.optional(),
    /**
     * The roots under which this node will let a caller watch a worktree.
     *
     * Node policy, and the reason the subscription operation can take an absolute
     * path at all: a path chosen by a consumer is the raw directive this package
     * refuses everywhere else, so the node says where that choice is allowed to
     * land and a request outside it is refused by name. A profile that declares
     * none observes no worktree, which is what every profile written before this
     * field means — the operation exists and answers that it was never allowed.
     */
    observableWorktreeRoots: z
      .array(absolutePath('observable worktree root must be absolute'))
      .max(32)
      .optional(),
  })
  .superRefine((profile, context) => {
    if (profile.releaseLifecycleTransport && !profile.releaseLifecycleTopic) {
      context.addIssue({
        code: 'custom',
        path: ['releaseLifecycleTransport'],
        message: 'release lifecycle transport requires a declared topic',
      });
    }
  });
export type HostAppsProfile = z.infer<typeof HostAppsProfileSchema>;

/** The adapters a node can host, defaulting to the one it supervises with. */
export function hostAppsAdapters(
  profile: HostAppsProfile,
): readonly HostAppsProfile['mode'][] {
  return profile.adapters ?? [profile.mode];
}

/**
 * Top-level keys an earlier suite accepted in `host-apps-profile/v1` and a later one removed.
 * The profile is operator-owned, so a removed key is never dropped silently: the installer
 * refuses before it touches the node and names the key and the edit that clears it.
 */
const REMOVED_PROFILE_KEYS: Readonly<Record<string, string>> = {
  observationEpochs:
    'removed in 0.201.0 with the observation-epochs subsystem (see docs/architecture/epochs.md)',
};

/** The refusal text for an installed profile this suite cannot read. */
export function explainUnreadableHostAppsProfile(
  profileFile: string,
  error: z.ZodError,
): string {
  const [first] = error.issues;
  const where = first?.path.join('.');
  const removed = error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys' && issue.path.length === 0
      ? issue.keys.filter((key) => key in REMOVED_PROFILE_KEYS)
      : [],
  );
  const remedy =
    removed.length > 0
      ? removed.map((key) => `"${key}" ${REMOVED_PROFILE_KEYS[key]}`).join('; ') +
        `. Delete ${removed.length === 1 ? 'that key' : 'those keys'} from the profile and run devkit update again; the node is unchanged.`
      : 'Correct or delete the named field in the profile and run devkit update again; the node is unchanged.';
  return (
    `host-apps-installed-profile-unreadable: ${profileFile}` +
    `${where ? ` at ${where}` : ''}${first ? `: ${first.message}` : ''}. ${remedy}`
  );
}

export async function readHostAppsProfile(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  profileFile?: string;
}): Promise<HostAppsProfile> {
  const profileFile = await resolveHostAppsProfileFile(input);
  return HostAppsProfileSchema.parse(JSON.parse(await readFile(profileFile, 'utf8')));
}
