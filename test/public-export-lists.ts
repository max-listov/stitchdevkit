/*
 * The public names of one package, as lists that are edited on purpose.
 *
 * Each list below records a main entry or a namespaced section of the owning
 * `exports` map. `test/public-surface-is-a-deliberate-list.test.ts`
 * reads the packages and refuses any difference from these lists in either direction, so a name
 * cannot enter or leave a package root without this file changing in the same commit, and the
 * edit is where the reason is written.
 *
 * `null` means the name has a user in this repository (another package, a script, a template or
 * a README); the test re-measures that, so a `null` that stops being true goes red. A name nothing
 * here uses carries a one-line reason instead: a consumer in the read-only import scan imports it, or
 * it is a deliberate surface; a name neither a consumer nor this repository uses does not stay.
 */

/** A list: public name (or subpath) -> `null` when something in this repository uses it, otherwise why it stays. */
/*
 * The public names of one package, as lists that are edited on purpose.
 *
 * Each list below records a main entry or a namespaced section of the owning
 * `exports` map. `test/public-surface-is-a-deliberate-list.test.ts`
 * reads the packages and refuses any difference from these lists in either direction, so a name
 * cannot enter or leave a package root without this file changing in the same commit, and the
 * edit is where the reason is written.
 *
 * `null` means the name has a user in this repository (another package, a script, a template or
 * a README); the test re-measures that, so a `null` that stops being true goes red. A name nothing
 * here uses carries a one-line reason instead: a consumer in the read-only import scan imports it, or
 * it is a deliberate surface; a name neither a consumer nor this repository uses does not stay.
 */

/** A list: public name (or subpath) -> `null` when something in this repository uses it, otherwise why it stays. */
export type PublicList = Readonly<Record<string, string | null>>;

/**
 * The name is imported by a consumer checkout. The scan is described in
 * `docs/architecture/package-boundaries.md`; it reads import lists, so it cannot see a consumer that
 * is not checked out where the scan runs.
 */
export const CONSUMER_SCAN =
  'imported by a consumer checkout in the read-only import scan';

/** The type a public function returns or takes: it stays exported so the signature can be written. */
export const SIGNATURE_TYPE =
  'the type a public function returns or takes: it stays exported so the signature can be written';

/** The runtime entry is one contract: its types and constants are the signatures of what consumers import from it. */
export const RUNTIME_CONTRACT =
  'the runtime entry is one contract: its types and constants are the signatures of what consumers import from it';

/** A consumer imports the name and reported its loss when it left the root. */
export const RESTORED =
  'imported by a consumer that reported its loss when the name left the root';

/** A consumer asked for the name to verify a result itself instead of keeping its own copy of the check. */
export const REQUESTED =
  'requested by a consumer that verifies the result itself instead of keeping a copy of the check';

/** The public half of artifact delivery, adopted by consumers with the managed deployment contract. */
export const ARTIFACT_DELIVERY =
  'artifact delivery: pack once, verify the identity, deploy the verified bytes; consumers adopt it with the managed deployment contract';

/** What a host can carry of a release, asked before a write, so a consumer reads the answer instead of deriving it. */
export const EXECUTION_CAPABILITY =
  'execution capability: which way of releasing a host can carry, and how firmly each resource is held, asked before anything is written';

/** The library half of `devkit-vendored`, for a project that checks its archives in its own tooling. */
export const VENDORED_ARCHIVES =
  'the library half of devkit-vendored: a project reads where its vendored archives stand from its own scripts';

/** A subpath that serves a closed directory of data files, not modules. */
export const CLOSED_DATA = 'a closed directory of grit plugin files, not modules';

/**
 * The producer half of evidence the engine reads. An application writes it through this name
 * (`docs/architecture/application-lifecycle-evidence.md`); no checkout in the scan does yet.
 */
export const APPLICATION_EVIDENCE =
  'the producer half of evidence the engine reads: an application writes it through this name';

/** A public schema is exported with the type it produces, so a consumer names that type without a second copy of its form. */
export const TYPE_BESIDE =
  'the type a public schema produces, exported beside it so a consumer never writes a second copy of the form';

/** The root of `stitchdevkit`. */
export const CORE_ROOT: PublicList = {
  ConsumerGateDeclaration: TYPE_BESIDE,
  ConsumerReceipt: TYPE_BESIDE,
  ConsumerUpdateApplyOutcome: TYPE_BESIDE,
  ConsumerUpdateResult: TYPE_BESIDE,
  ConsumerUpdateController: TYPE_BESIDE,
  ConsumerUpdateOwnerStatus: TYPE_BESIDE,
  ConsumerUpdateRunRequest: null,
  ConsumerUpdateSuiteIdentity: TYPE_BESIDE,
  DevKitPackageName: TYPE_BESIDE,
  GitSha: TYPE_BESIDE,
  OffsetInstant: TYPE_BESIDE,
  Sha256Hex: TYPE_BESIDE,
  UtcInstant: TYPE_BESIDE,
  PackageArtifactManifest: TYPE_BESIDE,
  ReleaseReceiptContent: null,
  ReleaseTransactionCursor: TYPE_BESIDE,
  ReleaseTransactionPlannedStages: TYPE_BESIDE,
  ReleaseTransactionStage: TYPE_BESIDE,
  SuiteVerificationResult: TYPE_BESIDE,
  ACTION_REQUIRED_EXIT: null,
  CONSUMER_RECEIPT_PATH: null,
  CanonicalReleaseTransactionEvent: null,
  CanonicalReleaseTransactionEventSchema: null,
  CanonicalReleaseTransactionReadOutcome: null,
  CanonicalReleaseTransactionReadOutcomeSchema: null,
  CodedError: null,
  CommandBoundError: null,
  CommandDescendants: null,
  CommandEnvironment: null,
  CommandOutcome: null,
  CommandOutput: null,
  CommandSpec: null,
  CommandStartError: null,
  ConsumerGateDeclarationSchema: CONSUMER_SCAN,
  ConsumerInstallDeclaration: null,
  ConsumerInstallDeclarationSchema: null,
  ConsumerReceiptSchema: null,
  DEVKIT_ARCHIVE_DIRECTORY:
    'the directory of the one installed archive, for a project that names the path its tooling must leave alone',
  CandidateGateProof: SIGNATURE_TYPE,
  ConsumerUpdateAdmissionRequest: null,
  ConsumerUpdateAdmissionRequestSchema: null,
  ConsumerUpdateAdmissionResponse: null,
  ConsumerUpdateAdmissionResponseSchema: null,
  ConsumerUpdateApplyOutcomeSchema: null,
  ConsumerUpdateControllerSchema: null,
  ConsumerUpdateOwnerProof: null,
  ConsumerUpdateOwnerStatusSchema: null,
  ConsumerUpdateResultSchema: null,
  ConsumerUpdateRunRequestSchema: null,
  ConsumerUpdateSuiteIdentitySchema: null,
  DEVKIT_PACKAGE_NAME: null,
  DEVKIT_REPOSITORY: null,
  DevKitPackageNameSchema: null,
  DevKitSuiteManifest: null,
  DevKitSuiteManifestSchema: CONSUMER_SCAN,
  GateAttestation: CONSUMER_SCAN,
  GateSource: REQUESTED,
  GateSourceSchema: REQUESTED,
  GateToolIdentity: null,
  GateToolIdentitySchema: null,
  GitShaSchema: null,
  OffsetInstantSchema:
    'the offset form of the instant, beside UtcInstantSchema in the wire-primitives table of docs/architecture/package-boundaries.md; the only reader in this repository is Quality, which takes it from the module, not from the root',
  OriginFreshness: null,
  OriginFreshnessSchema: null,
  PackageArtifactManifestSchema: null,
  Presence: null,
  RELEASE_TRANSACTION_STAGES: null,
  ReleaseOriginChannelStatement: null,
  ReleaseOriginEvidence: null,
  ReleaseOriginEvidenceSchema: null,
  ReleaseOriginManifest: null,
  ReleaseOriginManifestSchema: null,
  ReleaseOriginReadOutcome: null,
  ReleaseOriginReadOutcomeSchema: null,
  ReleaseReceipt: null,
  ReleaseReceiptContentSchema: null,
  ReleaseReceiptSchema: null,
  ReleaseTransactionCursorSchema: null,
  ReleaseTransactionLogReadOutcome: null,
  ReleaseTransactionLogReadOutcomeSchema: null,
  ReleaseTransactionPlannedStagesSchema: null,
  ReleaseTransactionReceiptReadOutcome: null,
  ReleaseTransactionReceiptReadOutcomeSchema: null,
  ReleaseTransactionStageSchema: null,
  RunScratch: null,
  RunScratchCleanupOperation:
    'the measured cleanup callback payload for scratch consumers',
  RunScratchCleanupOperationSchema: null,
  Sha256HexSchema: null,
  SuitePackage: null,
  SuiteVerificationResultSchema: null,
  UtcInstantSchema: null,
  WorkspacePackage: null,
  WorkspacePackageSchema: null,
  acquireRunScratch: null,
  ambientEnvironmentWith: null,
  assertPackedPackageContract: null,
  assertSuiteManifestIntact: null,
  verifyInstalledRelease: null,
  InstalledRelease: null,
  OriginInstalledRelease: SIGNATURE_TYPE,
  NpmInstalledRelease: SIGNATURE_TYPE,
  restoreDevkitArchive: null,
  publishHostedArchive: null,
  InstalledReleaseRefusal:
    'the error `verifyInstalledRelease` throws, with its code, for a reader that tells a missing archive from a forged record',
  buildPackageArtifact: null,
  canonicalDigest: null,
  canonicalJson: null,
  commandText: null,
  compareSemanticVersions: null,
  consumerOriginProfilePath: null,
  consumerUpdateResult: null,
  consumerUpdaterRuntimeDigest: null,
  createConsumerInstallPlan: null,
  createConsumerUpdateLaunch: null,
  createDirectoryByteMeasurement: null,
  createSuiteManifest: null,
  declaredEnvironment: null,
  deliverConsumerUpdateAdmission: null,
  describeOriginFreshness: null,
  describeSweptRunScratch: null,
  descriptorAccessMode: null,
  descriptorInfoInode: null,
  durableFiles: null,
  extractTargetUpdater: null,
  fetchSuite: null,
  fileSha256: null,
  findStaleVersionReferences: CONSUMER_SCAN,
  formatConsumerUpdateOutcome: null,
  candidateGateProof: null,
  gateInputDigest: null,
  gateReuseRefusal: CONSUMER_SCAN,
  gateToolIdentity: null,
  generateReleaseOriginIdentity: null,
  ignoreMissing: null,
  inspectConsumerGateProof: null,
  inspectSelf: null,
  isGitSha: null,
  isMissing: null,
  isSha256Hex: null,
  listProcessDescriptors: null,
  lstatOrNull: null,
  materializeReleaseOriginSource: null,
  materializeReleaseOriginSuite: null,
  measureDirectoryBytes: null,
  mkdirExactMode: null,
  orNullWhenAbsent: null,
  overranCommandBound: null,
  packageArchiveName: null,
  parseJsonOrNull: null,
  planConsumerUpdate: null,
  prepareConsumerUpdateTarget: null,
  presenceOf: null,
  promoteReleaseOrigin: null,
  publishReleaseOriginVersion: null,
  readConsumerOriginProfile: null,
  readOriginHostLabel: null,
  readOriginIssuerNode: null,
  readConsumerUpdateLease: null,
  readConsumerUpdateOwnerStatus: null,
  readDescriptorInfo: null,
  readDescriptorTarget: null,
  readDirentsOrEmpty: null,
  inspectInstalledConsumerUpdateController: null,
  readInstalledConsumerUpdateController: null,
  readOriginFreshness: null,
  readOriginRevisionFloor: null,
  readProcess: null,
  readReleaseOrigin: null,
  readReleaseOriginPrivateKey: null,
  readReleaseOriginPrivateKeySecure: null,
  readReleaseOriginPublicKey: null,
  readSuiteManifest: null,
  readTextOrNull: null,
  readdirOrEmpty: null,
  readlinkOrNull: null,
  releaseOriginKeyId: null,
  releaseOriginPublicKey: null,
  releaseOriginSidecarPath: null,
  replicateReleaseOrigin: null,
  requestConsumerUpdateCancellation: null,
  requireExitZero: null,
  runFiniteCommand: null,
  runTerminalCommand: null,
  signConsumerUpdateAuthority: null,
  signReleaseOriginValue: null,
  signalExitStatus: null,
  stageReleaseOrigin: null,
  statDescriptor: null,
  updateReleaseOriginChannel: null,
  verifyConsumerUpdateAuthority: null,
  verifyDevKitSuite: null,
  verifyInstalledConsumerRelease: CONSUMER_SCAN,
  verifyPackageArtifact: null,
  verifyReleaseOriginChannelStatement: null,
  verifyReleaseOriginManifestIdentity: null,
  verifyReleaseOriginValue: null,
  verifySelf: null,
  withFileFence: null,
  withRunScratch: null,
  writeConsumerOriginProfile: null,
  writeFileExactMode: null,
  writtenLockfiles: null,
};

/** The public runtime helper, independent of the Release engine entry. */
export const RUNTIME_ROOT: PublicList = {
  APPLICATION_STATE_HEARTBEAT_INTERVAL_MS: RUNTIME_CONTRACT,
  assertApplicationMatchesRelease: CONSUMER_SCAN,
  ApplicationRuntimeContext: RUNTIME_CONTRACT,
  readApplicationRuntimeContext: RUNTIME_CONTRACT,
  ApplicationRuntimeSnapshot: RUNTIME_CONTRACT,
  RuntimeApplication: RUNTIME_CONTRACT,
  ApplicationPublisherCloseBound: RUNTIME_CONTRACT,
  ApplicationPublisherFailure: RUNTIME_CONTRACT,
  ApplicationPublisherStatus: RUNTIME_CONTRACT,
  ApplicationStatePublisherConfig: RUNTIME_CONTRACT,
  ApplicationStatePublisher: RUNTIME_CONTRACT,
  createApplicationStatePublisher: null,
  ReleasedApplication: RUNTIME_CONTRACT,
  bindReleasedApplication: CONSUMER_SCAN,
  applicationStateRoot: null,
  RELEASE_STATE_ROOT_ENV: RUNTIME_CONTRACT,
};

/** The Quality verdict entry; other Quality contracts have deliberate leaf exports. */
export const QUALITY_ROOT: PublicList = {
  QualityVerdict: SIGNATURE_TYPE,
  evaluateQuality: null,
};

/** The owning export map outside the two namespaced groups and the root. */
export const CORE_SUBPATHS: PublicList = {
  './fs': null,
  './primitives': null,
  './canonical-json-web': null,
  './release-transition': null,
  './program-stitchkit': null,
  './darwin-native-packaging': null,
  './vendored-archives': null,
  './pm2-predecessor-maintenance': null,
  './runtime': null,
  './release': null,
  './quality': null,
};

/** The `./quality/` export group, with its namespace omitted from the keys. */
export const QUALITY_SUBPATHS: PublicList = {
  './biome': null,
  './biome-core': null,
  './biome-tailwind': null,
  './plugins/*': null,
  './passport': null,
  './backlog': null,
  './backlog/browser': null,
  './requirements': null,
  './policy': null,
};
