import type { TargetBindingStrategy } from '../../../src/release-availability.ts';
import type { NodeTrafficAnswer } from '../deployment/deployment-traffic.ts';
import type { ReleaseActivationAttempt } from '../managed-application/application-activation-attempt.ts';
import type {
  ProcessActivationEvidence,
  ProcessActivationResult,
} from '../process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
  ReleaseProcessDecision,
  ReleaseProcessSnapshot,
} from '../process/process-binding.ts';
import type { DeclaredBootProbe } from './boot-probe.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from './commands.ts';
import type { PrivateRuntimeEnvironment } from './environment.ts';
import type { ManagedLogLifecycle } from './managed-log-lifecycle.ts';
import type { NodeDirectoryCapability } from './node-directories.ts';
import type { NodeSocketCapability } from './node-sockets.ts';
import type { ReleaseProbePhase } from './probe-phase.ts';
import type { ReleaseProject, RepositoryReleaseProject } from './project.ts';
import type { SystemdHandshake, SystemdManagedPolicy } from './systemd-policy.ts';
import type { SystemdScheduleBinding } from './systemd-schedule.ts';
import type { TrafficSwitchingExplanation } from './traffic-switching.ts';
import type { WireServiceRequest } from './wire-service-contract.ts';

export interface RuntimeIdentity {
  name: string;
  version: string;
  lockfileSha256: string;
}

export interface ReleaseRuntimeAdapter {
  id: string;
  inspect(root: string): Promise<RuntimeIdentity>;
  assertCurrent(root: string): Promise<RuntimeIdentity>;
  /** The files of the release tree `inspect` reads, relative to it; the commit must hold them. */
  treeFiles?: readonly string[];
  /**
   * How a release asks the node it targets which runtime that node would run, before it
   * publishes the commit, names a version or sends a byte: the node answers `versionCommand`,
   * and the answer must equal the version the commit declares. The node's own `assertCurrent`
   * asks the same question later, when the release has already paid for publication.
   */
  node?: ReleaseRuntimeNodeQuestion;
}

interface ReleaseRuntimeNodeQuestion {
  /** The command the node runs, as its release launcher finds it, whose output is the version. */
  versionCommand: readonly [string, ...string[]];
  /** The version a commit declares, read from the files `read` returns at that commit. */
  declaredVersion(read: (pathname: string) => Promise<string | null>): Promise<string>;
  /** What the operator does on the node so it answers `version`. */
  remediation(version: string): string;
}

export interface ReleaseHostRequirementContext {
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  environment: Readonly<Record<string, string>>;
}

export interface ReleaseHostRequirement {
  id: string;
  requirement: 'required' | 'optional';
  remediation: string;
  /**
   * Brings onto the host what `check` asks for when the candidate names it and the host does
   * not hold it yet: a runtime that lives outside the release root and whose version a package
   * inside it decides. A release runs it once the candidate's dependencies are installed, before
   * `check`, before the project's preflight command and before any stage that changes the
   * database, whether the candidate was prepared now or retained; a rollback runs it once the
   * retained release serves. A verification of what already serves never runs it, so reading a
   * release changes nothing on the host. It is safe to
   * repeat, bounded in time, and removes nothing another release on the host may still run.
   */
  prepare?(context: ReleaseHostRequirementContext): Promise<void>;
  check(context: ReleaseHostRequirementContext): Promise<void>;
}

export interface ReleaseBuildCache {
  id: string;
  candidatePath: string;
  statePath: string;
  keyFiles: string[];
  /** A miss of the exact key: build cold (`exact`, the default) or restore the newest earlier entry. */
  restore?: 'exact' | 'nearest';
  /** How the cache's bytes travel between the node state and the candidate: a copy (the default) or hard links. */
  transfer?: 'copy' | 'link';
  /**
   * Globs, relative to the cache, of the files a `link` cache's build writes where they lie:
   * copied each way while every other file is linked.
   */
  writtenInPlace?: string[];
}

export interface ReleasePrepareCache {
  id: string;
  candidatePaths: string[];
  statePath: string;
  keyFiles: string[];
}

export interface ReleaseBuildInputContext {
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  environment: Readonly<Record<string, string>>;
}

export interface ReleaseBuildInputProvider {
  id: string;
  components: string[];
  /** Optional exact build ownership, in addition to component ownership. */
  builds?: string[];
  fingerprint(context: ReleaseBuildInputContext): Promise<string>;
}

interface ReleaseContentInspection {
  desiredFingerprint: string;
  currentFingerprint: string;
  changes: string[];
  requiredOverwriteScopes: string[];
}

export interface ReleaseContentCapability {
  id: string;
  components: string[];
  /** Providers whose post-apply digest must equal desiredFingerprint. */
  buildInputProviderIds?: string[];
  overwriteScopes: string[];
  inspect(context: ReleaseBuildInputContext): Promise<ReleaseContentInspection>;
  backup(context: ReleaseBuildInputContext): Promise<{ id: string; digest: string }>;
  apply(
    context: ReleaseBuildInputContext,
    input: { changes: string[]; overwriteScopes: string[] },
  ): Promise<void>;
}

export interface ReleaseComponentCommands {
  gates: Record<string, ReleaseGateCommand>;
  builds: Record<string, ReleaseBuildCommand>;
}

export interface ReleaseImpactPolicy {
  ignoredPaths: string[];
}

export interface ReleaseProbeContext {
  activation?: ReleaseActivationAttempt | null;
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  environment: Readonly<Record<string, string>>;
  processBindings: Readonly<Record<string, ReleaseProcessBinding>>;
}

export interface ReleaseProbeAttemptDetail {
  responseStatus?: number;
}

export interface ReleaseProbe {
  id: string;
  phase: ReleaseProbePhase;
  dependsOn?: string[];
  process?: string;
  retry?: {
    maxAttempts: number;
    backoffMs: number[];
    budgetMs: number;
  };
  availability?: {
    environmentNames: string[];
    requirement: 'required' | 'optional';
    remediation: string;
  };
  prerequisites?: ReleaseHostRequirement[];
  /**
   * Product data this probe needs before its verdict means anything.
   *
   * An authenticated probe whose principal is created by the seed answers
   * "authorization required" on a database nobody has seeded, and the release
   * is declared unsuccessful — while the code is out, the processes are alive
   * and the public probes answer. "The principal does not exist yet" and "the
   * principal refused" are different facts, and the first is the expected state
   * of a first deployment.
   *
   * Declaring it does not make the probe optional. It makes the failure legible:
   * a probe that needs seeded data and ran on a release that seeded nothing
   * fails naming the stage that owes it, instead of naming the product.
   */
  requires?: 'seeded';
  verify(context: ReleaseProbeContext): Promise<ReleaseProbeAttemptDetail | undefined>;
}

export interface ReleaseProcessContext {
  /** The execution node's resolved profile, preserved through activation and recovery. */
  nodeProfileFile?: string | undefined;
  activation?: ReleaseActivationAttempt | null;
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  currentLink: string;
  stateRoot: string;
  /**
   * The ports the node issued for this deployment, by declared name.
   *
   * A supervisor derives a process definition from this context, so the ports
   * have to reach it here or the definition is written without them — which is
   * how a filed reservation and a listening role came to disagree while every
   * signal said the release succeeded.
   */
  issuedPorts?: Readonly<Record<string, string>> | undefined;
  /**
   * The standby ports the node issued roles served through its traffic switch, keyed like
   * `issuedPorts` by the declared name of the port each stands in for.
   */
  issuedStandbyPorts?: Readonly<Record<string, string>> | undefined;
  /** The database the node issued this deployment, by declared name. */
  issuedDatabase?: Readonly<Record<string, string>> | undefined;
}

/** Supervisor-issued proof that predecessors stopped before a maintenance window mutated state. */
export interface MaintenanceProcessQuiescence {
  entries: Record<string, { snapshot: ReleaseProcessSnapshot }>;
}

/**
 * What a supervisor is told about the processes an operation moves: their bindings, what was
 * observed before, the action each one takes and how `current` switches. A maintenance quiescence
 * and its later observation hold exactly this; an activation holds it with what a start needs
 * (`ReleaseProcessActivationInput`).
 */
interface ReleaseProcessActivationPlan {
  /** Engine-observed maintenance stop, authenticated again before replacing a stopped predecessor. */
  maintenanceQuiescence?: MaintenanceProcessQuiescence;
  /** The engine durably records stop/start boundaries before the supervisor proceeds. */
  checkpoint?: (result: ProcessActivationResult) => Promise<void>;
  /** Preserve the old log interval, then begin candidate verification immediately before its start. */
  beforeCandidateStart?: (names: readonly string[]) => Promise<void>;
  /** Immutable per-process successor capture context for generation-scoped handoffs. */
  applicationActivationEnvironment?: Readonly<Record<string, string>>;
  sameRelease: boolean;
  previouslyVerified: boolean;
  targetBindingStrategy: TargetBindingStrategy;
  selectedProcesses: string[];
  bindings: Record<string, ReleaseProcessBinding>;
  before: Record<string, ReleaseProcessSnapshot>;
  actions: Record<string, ReleaseProcessAction>;
  /** Switch the canonical release link exactly once, after target readiness. */
  switchCurrent(): Promise<void>;
  /**
   * Restore the canonical release link after a failed handoff that had already
   * switched it. The release engine always supplies this operation; it is optional
   * in the public shape only for source compatibility with direct adapter fixtures.
   */
  restoreCurrent?(): Promise<void>;
}

/** The plan of an activation with what its starts need. */
export interface ReleaseProcessActivationInput extends ReleaseProcessActivationPlan {
  /**
   * The private runtime file as the operation that activates read it. A supervisor that delivers
   * environment by value gives each process it starts these values with its generation's own
   * bindings on top; one that names the file to the process manager ignores them. The values
   * never enter generation identities, process snapshots or release evidence.
   */
  privateEnvironment: PrivateRuntimeEnvironment;
}

/** The routes the front proxy sends to one address instead of their processes' ports. */
export interface ReleaseRouteUpstreams {
  /** The loopback `<host>:<port>` they go to. */
  listen: string;
  /** The ids of the routes, as the runtime manifest names them. */
  routes: readonly string[];
}

export interface SystemdManagedBootBinding {
  /** Absolute interpreter/runtime; defaults to the node runtime store when omitted. */
  launcher?: string;
  /** Fixed argv passed to `launcher` before the release process executable (e.g. `['--bun']`). */
  launcherArgs?: readonly string[];
  /** Fixed argv appended after the release process executable. Shell execution is forbidden. */
  args?: readonly string[];
  user: string;
  group: string;
  /** Bounded effective cgroup and failure policy owned by the revision-bound unit. */
  policy?: SystemdManagedPolicy;
  /** The process reports its own readiness (`Type=notify`); absent means started once forked. */
  handshake?: SystemdHandshake;
  /** Node-enforced stdout/stderr lifecycle; absent only on retained historical units. */
  logLifecycle?: ManagedLogLifecycle;
  /**
   * Node-owned sockets this process may reach, by capability name.
   *
   * The managed sandbox makes everything outside the state root read-only, and
   * connecting to a unix socket needs write access to its inode. A capability
   * is the ask; the node resolves it to a path and the unit carries the
   * resulting `ReadWritePaths` entry, so the grant is part of unit evidence.
   */
  nodeSockets?: readonly NodeSocketCapability[];
  /** Node-owned directories this process may write, by capability name. */
  nodeDirectories?: readonly NodeDirectoryCapability[];
  /**
   * Wire services this process serves. The unit gives it a private runtime directory for their sockets,
   * declares each service once the process runs and withdraws it when the unit stops.
   */
  wireServices?: readonly WireServiceRequest[];
  /** Stop boundary for a unit declared without the managed preset; the preset derives its own. */
  stopTimeoutMs?: number;
  /** Exit codes beside 0 with which the process reports a stop it was asked for (`SuccessExitStatus`). */
  successExitCodes?: readonly number[];
  /**
   * Readiness proof used by activation and reboot reconcile: either a loopback
   * HTTP endpoint, or the canonical application state the engine already owns.
   * The historical shape without a discriminant is read as HTTP.
   */
  probe: DeclaredBootProbe | { url: string; timeoutMs: number };
}

/** Input form of `SystemdManagedBootBinding` where `group` may be omitted and defaults to `user`. */
type SystemdManagedBootBindingInput = Omit<SystemdManagedBootBinding, 'group'> & {
  /** OS group the unit runs under; defaults to `user` when omitted. */
  group?: string;
};

/** Input form of a systemd process binding accepted by `SystemdSupervisorConfig['processes']`. */
export interface SystemdProcessBindingInput {
  unit: string;
  /** Opt-in ownership of the installed revision-bound unit. */
  boot?: SystemdManagedBootBindingInput;
}

export interface SystemdRuntimeProcessBinding {
  unit: string;
  /** Opt-in ownership of the installed revision-bound unit. */
  boot?: SystemdManagedBootBinding;
}

export interface ReleaseProcessSupervisor {
  id: string;
  /**
   * Read, before a maintenance window opens, everything its quiescence needs: the rows, their
   * authenticated bindings, the stop policies and timeouts. It changes nothing — production still
   * serves while it runs — so a refusal costs no outage. The answer is handed back unopened to
   * `quiesceMaintenance`, which fences against it.
   */
  admitMaintenance?(
    context: ReleaseProcessContext,
    input: {
      processes: string[];
      selectedProcesses: string[];
      bindings: Record<string, ReleaseProcessBinding>;
    },
  ): Promise<unknown>;
  /** Observe a consumer-owned quiesce without weakening ordinary activation admission. */
  quiesceMaintenance?(
    context: ReleaseProcessContext,
    input: {
      processes: string[];
      selectedProcesses: string[];
      bindings: Record<string, ReleaseProcessBinding>;
      /** What `admitMaintenance` read before the window opened. */
      admission: unknown;
      quiesce(): Promise<void>;
    },
  ): Promise<MaintenanceProcessQuiescence>;
  assertMaintenanceQuiesced?(
    context: ReleaseProcessContext,
    proof: MaintenanceProcessQuiescence,
  ): Promise<void>;
  /** Restore a captured pre-DevKit predecessor; false means no capture exists. */
  recoverInitial?(context: ReleaseProcessContext): Promise<boolean>;
  /**
   * Refuse, before the release runs its first runtime stage, what the activation would refuse
   * later: storage the supervisor cannot close before it receives private runtime values (it may
   * close its own storage here), a predecessor among `stopping` it could not stop. The engine asks
   * once per release run; `stopping` is empty while an open maintenance window already holds the
   * stop.
   */
  assertActivatable?(
    context: ReleaseProcessContext,
    input: { stopping: readonly string[] },
  ): Promise<void>;
  /**
   * The values the supervisor itself reads from the deployment's private file when it starts a
   * process (systemd: the unit's `EnvironmentFile=`, by systemd's grammar). Before a release
   * switches, the engine compares them with the application's reading of the same file and
   * refuses a variable they disagree on. A supervisor that hands a process the values the engine
   * read, or never reads the file, leaves it out.
   */
  readEnvironmentFile?(file: string): Promise<Readonly<Record<string, string>>>;
  /**
   * After an activation that failed before it completed, remove the registrations of this
   * release's own candidates among `processes` that the supervisor no longer runs, so the next
   * release starts them afresh; the names removed. A live process and a row of another release
   * are not touched.
   */
  retireStoppedCandidates?(
    context: ReleaseProcessContext,
    input: { processes: readonly string[] },
  ): Promise<string[]>;
  /** Static supervisor ownership used to validate desired runtime targets. */
  runtimeBindings?: {
    kind: 'systemd';
    processes: Readonly<Record<string, SystemdRuntimeProcessBinding>>;
    /**
     * Roles that have no process between their runs, by name: systemd starts each on its
     * schedule. They are not processes — nothing observes, probes or hands them off — and the
     * engine installs, arms and removes them with the release (`adapters/systemd-schedules.ts`).
     */
    schedules?: Readonly<Record<string, SystemdScheduleBinding>>;
  };
  capabilities?: {
    targetBindingHandoff: boolean;
  };
  /**
   * Whether each port of the deployment is placed with a standby port beside it, because the node
   * runs its dual-slot roles behind a traffic switch; false when absent.
   */
  placesStandbyPorts?(project?: ReleaseProject): Promise<boolean>;
  /**
   * Where the front proxy sends the routes the supervisor moves itself, settled before the routes
   * are installed; null, or absent, when every route goes to its process's own port.
   */
  routeUpstreams?(context: ReleaseProcessContext): Promise<ReleaseRouteUpstreams | null>;
  /** What the next release will do with the routes' traffic; absent where the supervisor moves none. */
  explainTrafficSwitching?(
    project: RepositoryReleaseProject,
    node?: NodeTrafficAnswer,
  ): Promise<TrafficSwitchingExplanation>;
  /**
   * Verifies host-level deployment access prerequisites (such as POSIX ACL binaries) before any
   * database mutation or service stop. Absent when the supervisor does not manage deployment access.
   */
  preflightAccess?(): Promise<void> | void;
  /**
   * What the activation would be refused for, asked before `current` moves or a process is touched,
   * for every strategy: the zero-downtime handoff's refusals, and for a release that restarts its
   * processes the refusals of putting its routes where they go once they run (`routeUpstreams`).
   * Absent when the supervisor has nothing to ask ahead.
   */
  preflightTargetBindingHandoff?(
    context: ReleaseProcessContext,
    input: Pick<ReleaseProcessActivationInput, 'actions' | 'targetBindingStrategy'>,
  ): Promise<void>;
  /**
   * Why a zero-downtime release of `context` cannot move its traffic through the node's switch yet
   * and restarts its processes once instead (`disruptive`): the switch answers, and the front proxy
   * still sends some routes straight to their processes. The restart puts node-managed routes behind
   * the switch and registers the services of project-owned ones; the reason names what follows.
   * Null when there is nothing a restart would give the switch: the routes go through it, only the
   * project's vhost is left to point at it, or the node has no switch that answers, which the
   * zero-downtime release refuses by itself. Asked once, before the release measures availability.
   */
  routesBypassSwitch?(context: ReleaseProcessContext): Promise<string | null>;
  inspect(
    context: ReleaseProcessContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  plan(
    context: ReleaseProcessContext,
    input: {
      sameRelease: boolean;
      previouslyVerified: boolean;
      selectedProcesses: string[];
      bindings: Record<string, ReleaseProcessBinding>;
    },
  ): Promise<Record<string, ReleaseProcessDecision>>;
  activate(
    context: ReleaseProcessContext,
    input: ReleaseProcessActivationInput,
  ): Promise<ProcessActivationResult>;
  assertHealthy(
    context: ReleaseProcessContext,
    input: {
      evidence: ProcessActivationEvidence;
      /** Fresh immutable recovery baseline; historical activation remains unchanged. */
      expectedSnapshots?: Record<string, ReleaseProcessSnapshot>;
    },
  ): Promise<void>;
  /**
   * The environment names each activated process carries that neither its generation nor the
   * private file the release delivered declares, by process. A supervisor that cannot read a
   * process's environment does not implement it.
   */
  observeUndeclaredEnvironment?(
    context: ReleaseProcessContext,
    input: {
      evidence: ProcessActivationEvidence;
      /** The names, never the values, of the private file snapshot the release delivered. */
      privateEnvironmentNames: readonly string[];
    },
  ): Promise<Record<string, string[]>>;
  captureRuntimeLogCursor?(
    context: ReleaseProcessContext,
    processName: string,
  ): Promise<string>;
  /**
   * The process's log after `cursor`, page by page of whole lines, until `visit` answers `true`:
   * a window of any size is read without holding it, and a lost cursor refuses.
   */
  scanRuntimeLogSince?(
    context: ReleaseProcessContext,
    processName: string,
    cursor: string,
    visit: (page: string) => boolean | undefined,
    options?: { readonly slot?: 'canonical' | 'standby' },
  ): Promise<void>;
}
