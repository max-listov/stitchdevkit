import type { publishConsumerUpdateAuthorityDeclaration } from '../../consumer-update/authority-declaration.ts';
import type { publishInstalledConsumerUpdateController } from '../../consumer-update/controller-install.ts';
import type { ConsumerUpdateIssuerProfile } from '../../consumer-update/issuer-contract.ts';
import type { StageCapture, StageRun } from '../../engine/command.ts';
import type { NodeObservationServiceDeclaration } from '../../node/observation/declaration.ts';
import type { NodePlaneManifest } from '../../node/read/plane-manifest.ts';
import type {
  NodeUpdateAuthority,
  NodeUpdateSource,
} from '../../node/update/contract.ts';
import type { NodeEngineFreshness } from '../../node/update/engine-freshness.ts';
import type { NodeUpdateScheduler } from '../../node/update/scheduler-contract.ts';
import type { NodeSurface } from '../../node/update/surface.ts';
import type { verifyInstalledNodeSurface } from '../../node/update/verification.ts';
import type { RuntimeOwnerServiceDeclaration } from '../../runtime/owner/owner-declaration.ts';
import type { ReclaimedNodeSurface } from '../generations.ts';
import type { LaunchdController } from '../launchd.ts';
import type {
  EnsureSignedBundleInput,
  EnsureSignedBundleResult,
} from '../macos-bundle/bundle.ts';
import type { NodeCapabilityRecord, NodeIdentity } from '../node-identity.ts';
import type { OriginBinding } from '../origin-binding.ts';
import type { hostAppsPlatformPaths } from '../paths.ts';
import type { Pm2ManagerScope } from '../pm2/scope.ts';
import type { HostAppsProfile } from '../profile.ts';

/** The paths of one platform's install, resolved against its target root. */
export type HostAppsPaths = ReturnType<typeof hostAppsPlatformPaths>;

/** What `installHostApps` is asked to install, and the seams a test replaces. */
export type HostAppsInstallInput = {
  packageRoot: string;
  targetRoot?: string;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  surfaceUpdateSource?: NodeUpdateSource;
  expectedAuthority?: NodeUpdateAuthority;
  /** Install into a dedicated `<version>-dev.<shortHash>` generation slot without touching signed generations. */
  devBuildHash?: string;
  verifyCandidate?: typeof verifyInstalledNodeSurface;
  signal?: AbortSignal;
  onSwitch?: () => void;
  profileMode?: HostAppsProfile['mode'];
  /**
   * What this node may observe, beside what it supervises.
   *
   * The profile has carried this since per-deployment adapters landed and the
   * installed operator has composed them since then — but the installer never
   * wrote the field, so a Linux node got `systemd` alone and every PM2
   * deployment on the machine stayed `unsupported-contract`. The mechanism existed
   * and nothing called it.
   */
  adapters?: readonly HostAppsProfile['mode'][];
  /** Where PM2 is on this node, when it is not on the bounded system path. */
  pm2Command?: string;
  /** Explicit PM2 daemon homes (`PM2_HOME` + owning `osUid`) this node may enumerate. */
  observedPm2Scopes?: readonly Pm2ManagerScope[];
  /**
   * Where the installing operator's PATH finds PM2, asked when the profile hosts PM2 and names
   * none. Defaults to `Bun.which('pm2')`; a test answers in its place.
   */
  resolvePm2?: () => string | null;
  /** How long this node holds a freed port before issuing it again. */
  portQuarantineMs?: number;
  routes?: NonNullable<HostAppsProfile['routes']>;
  /** Resolve runtime and route exposure classes without granting nginx ownership. */
  exposureAddresses?: NonNullable<HostAppsProfile['routes']>['exposureAddresses'];
  nodeId?: string;
  environment?: string;
  /** Operator-owned runtime service declaration to persist in the node profile. */
  runtimeOwnerService?: RuntimeOwnerServiceDeclaration;
  consumerUpdateIssuer?: ConsumerUpdateIssuerProfile;
  /**
   * Operator-owned observation service declaration to persist in the node profile.
   *
   * The same shape and the same reason as the runtime owner beside it: the callers
   * are a list of names on somebody's fleet, so the node supplies them and the
   * package decides only what a caller may do. Without this input the declaration
   * could reach a node exclusively by an already-written profile file, which is
   * how the Linux nodes have it and why a freshly installed Mac never could —
   * the install had no way to be told, and a missing input reads from the outside
   * exactly like a platform that does not support the service.
   */
  observationService?: NodeObservationServiceDeclaration;
  /**
   * Bind this machine to a signed origin as part of installing the surface.
   *
   * Here because this is the one command that already runs as root, already
   * owns `/etc/stitchdevkit`, and already knows the machine. The binding used
   * to have a reader and no writer, so across a whole fleet nothing was bound
   * and every consumer resolved from the mirror by default.
   */
  originBinding?: { originRoot: string; publicKeyPath: string; allowBehind?: boolean };
  now?: () => Date;
  buildBinary?: (source: string, destination: string) => Promise<void>;
  /** Test seam for the host-owned systemd activation transaction. */
  systemd?: {
    run: StageRun;
    capture: StageCapture;
    readExecutable?: (pid: number) => Promise<string>;
    sleep?: (milliseconds: number) => Promise<void>;
  };
  /** Exercise activation against a host-shaped root with an injected manager. */
  activateSystemd?: boolean;
  /** Test seam for the user-domain launchd activation transaction. */
  launchd?: LaunchdController;
  /** Exercise launchd activation against a host-shaped root. */
  activateLaunchd?: boolean;
  /** Developer ID Application signing identity for `StitchDevKit.app` on macOS. */
  signingIdentity?: string;
  /** Force rebuilding and re-signing `StitchDevKit.app` even when its digest and signature are current. */
  forceBundle?: boolean;
  /** Test seam for ensuring the signed macOS bundle without running host codesign tools. */
  ensureBundle?: (input: EnsureSignedBundleInput) => Promise<EnsureSignedBundleResult>;
  /** Test seam for reading a child process's parent PID on Darwin wrapped launches. */
  readParentPid?: (pid: number) => Promise<number | null>;
  /** Isolated activation tests supply both the candidate and live-reader proofs. */
  verifyCatalog?: (executable: string, catalogFile: string) => Promise<void>;
  verifyResident?: (socketPath: string, pid: number) => Promise<void>;
};

/**
 * The names of the one executable every installed command is a link to.
 *
 * They are defined and exported by `host-apps/install.ts`, which is where the installer's
 * consumers import them from; the stages receive them from there instead of importing back.
 */
export interface SurfaceBinary {
  /** The file name of the physical binary inside a generation. */
  binary: string;
  /** The entry point the binary is compiled from, relative to the package root. */
  source: string;
  /** The program that compiles it. */
  compiler: string;
  /** Every command name linked to the binary. */
  commands: readonly string[];
}

/** What the resident read service reports about its activation on this node. */
export interface ResidentReadActivation {
  status: 'not-applicable' | 'projected' | 'reconciled' | 'active';
  manager: 'systemd' | 'launchd' | null;
  executable: string | null;
  /** Signed macOS bundle launcher wrapping `executable`, when launched through `StitchDevKit.app`. */
  bundleExecutable?: string | null;
  generation: string | null;
  pid: number | null;
  bootstrap?: 'initial' | 'retried-transition-race';
  bootstrapAttempts?: 1 | 2;
}

/**
 * What a platform's install put in place beside the generation. A unit the platform does not have
 * is `null`: macOS has no boot unit or systemd timer; both macOS (`launchd`) and Linux (`systemd`)
 * report their native update scheduler status in `updateScheduler`.
 */
interface PlatformServices {
  bootUnit: string | null;
  updateTimer: string | null;
  updateScheduler: NodeUpdateScheduler | null;
  readServiceUnit: string | null;
  residentReadActivation: ResidentReadActivation;
}

/** Prepared paths let the installer publish the candidate before any service starts reading it. */
export interface PreparedPlatformServices
  extends Pick<PlatformServices, 'bootUnit' | 'updateTimer' | 'readServiceUnit'> {
  activate(): Promise<PlatformServices>;
}

/** The service declaration a profile asked for, as the receipt reports it. */
export interface PublishedServiceDeclaration {
  service: string;
  path: string;
  sha256: string;
  callers: number;
  nodeConfigFile: string;
  listing: 'listed' | 'already-listed';
}

/** What a published service descriptor looks like in the receipt. */
export interface PublishedServiceDescriptor {
  service: string;
  path: string;
  sha256: string;
}

/** The receipt of one install, `host-apps-install-receipt/v2`. */
export type HostAppsInstallReceipt = {
  schema: 'host-apps-install-receipt/v2';
  version: string;
  executable: string;
  /**
   * Every installed command, keyed by the name it has on disk.
   *
   * It was a fixed object with one camel-cased field per command, so shipping a
   * command meant editing this shape too — and forgetting to was not a compile
   * error, just a receipt that quietly under-reported what the node had.
   */
  commands: Readonly<Record<string, string>>;
  binary: {
    path: string;
    sha256: string;
    bytes: number;
    logicalCommands: number;
  };
  profile: HostAppsProfile;
  identity: NodeIdentity;
  capabilities: NodeCapabilityRecord;
  nodePlane: { manifest: NodePlaneManifest; sha256: string };
  engineFreshness: NodeEngineFreshness;
  surface: NodeSurface;
  stateRoot: string;
  bootUnit: string | null;
  /** The unit that wakes up to notice a release, when this node has one. */
  updateTimer: string | null;
  /** Native scheduler projection or observed activation (`launchd` on macOS, `systemd` on Linux). */
  updateScheduler: NodeUpdateScheduler | null;
  /** Resident bounded read service, installed only where systemd owns lifecycle. */
  readServiceUnit: string | null;
  /** Owner-generated Wire descriptor, installed only beside the Linux resident service. */
  observationDescriptor: PublishedServiceDescriptor | null;
  /**
   * The service declaration this install published, and where it was listed.
   *
   * Three answers rather than two, because a node that declares no callers and a
   * node whose declaration failed to land are different states with different
   * fixes, and a receipt that said nothing about either would have made the
   * second look like the first. `null` is a node whose profile asks for no
   * declaration at all.
   */
  observationDeclaration: PublishedServiceDeclaration | null;
  runtimeOwnerDescriptor?: PublishedServiceDescriptor | null;
  runtimeOwnerDeclaration?: PublishedServiceDeclaration | null;
  consumerUpdateAuthorityDeclaration?: Awaited<
    ReturnType<typeof publishConsumerUpdateAuthorityDeclaration>
  > | null;
  consumerUpdateController?: Awaited<
    ReturnType<typeof publishInstalledConsumerUpdateController>
  >;
  residentReadActivation?: ResidentReadActivation;
  /**
   * The generations this install gave back, and what they cost.
   *
   * Named in the receipt because a silent removal is no better than a silent
   * accumulation: the node compiled a generation per install and removed none,
   * and the way anybody found out was `df`.
   */
  reclaimedSurfaces: ReclaimedNodeSurface[];
  /* Reported on every install, bound or not: an unbound machine is a state. */
  originBinding: OriginBinding;
  /**
   * When this machine now runs a version its bound origin does not know.
   *
   * The comparison existed and worked — binding refuses a store offering less than
   * the version being installed, which once saved a node from resolving a release
   * twenty-eight minors old as authority — but it ran only at the moment of
   * BINDING. With a binding already in place an ordinary install compared nothing,
   * so a machine could walk seven releases past its own signed copy while the
   * receipt kept saying `bound` at the old channel version. Measured on a live
   * Darwin node: the node ran 0.125.0 while its replica's channel head said 0.118.0
   * and its release directory held five entries, none of them from the last seven
   * waves.
   *
   * A notice rather than a refusal, because installing from a clone at a tag is a
   * legitimate path and the operator may have no delivery to that machine at all —
   * which was exactly the case. `null` when the origin is at or ahead of what was
   * installed, or when there is no binding to compare against.
   */
  originBehindInstalled: { origin: string; installed: string } | null;
};
