import {
  APPLICATION_EVIDENCE,
  ARTIFACT_DELIVERY,
  CONSUMER_SCAN,
  EXECUTION_CAPABILITY,
  type PublicList,
  REQUESTED,
  RESTORED,
  SIGNATURE_TYPE,
  TYPE_BESIDE,
} from './public-export-lists.ts';

/** The main Release entry of `stitchdevkit/release`. */
export const RELEASE_ROOT: PublicList = {
  ReleaseTransitionDeclaration: TYPE_BESIDE,
  processSnapshotEpochStartMs:
    'release readers use clock-qualified process starts without treating monotonic counters as epoch milliseconds',
  RuntimeOsIdentity: TYPE_BESIDE,
  RuntimeOsIdentitySchema:
    'the public PM2 declaration seals the non-root operating-system credentials in each runtime generation',
  WireService: null,
  WireServiceSchema: null,
  WireKitManifestSchema: null,
  WireKitManifest: TYPE_BESIDE,
  Pm2PredecessorReplacementRequests: TYPE_BESIDE,
  ComponentPublication: TYPE_BESIDE,
  ComponentSelection: TYPE_BESIDE,
  RequestedComponents: TYPE_BESIDE,
  ComponentReleasePlan: TYPE_BESIDE,
  CalendarVersion: TYPE_BESIDE,
  ComponentGraph: TYPE_BESIDE,
  DatabaseMaintenanceRecoveryValidation: TYPE_BESIDE,
  DatabaseMaintenanceUnchangedValidation: TYPE_BESIDE,
  DatabaseMaintenanceOperatorInput:
    'Input binds an owner-approved external restoration receipt to the original failure',
  DatabaseMaintenanceOperatorValidation: TYPE_BESIDE,
  DeploymentRootRegistry: TYPE_BESIDE,
  RETIRED_DEPLOYMENT_HANDOFF_ENV:
    'the canonical environment variable carrying the engine-issued retired-deployment handoff path to pre-activation source gates',
  RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV:
    'binds a materialized retired-deployment handoff to the gated repository root so unit tests on synthetic Git checkouts stay isolated',
  RetiredDeploymentHandoffSchema:
    'validates the sealed retired-deployment handoff JSON issued during relocated deployment source gates',
  RetiredDeploymentHandoff: TYPE_BESIDE,
  RetiredHandoffLocalLocation: SIGNATURE_TYPE,
  ReadRetiredDeploymentHandoffOptions: SIGNATURE_TYPE,
  VerifyRetiredDeploymentHandoffOptions: SIGNATURE_TYPE,
  ResolveDeploymentPredecessorCommitOptions: SIGNATURE_TYPE,
  ResolvedDeploymentPredecessorCommit: SIGNATURE_TYPE,
  ProbeRetiredDeploymentHandoffInput: SIGNATURE_TYPE,
  ProjectRetiredHandoffTarget: SIGNATURE_TYPE,
  WithMaterializedRetiredHandoffOptions: SIGNATURE_TYPE,
  readRetiredDeploymentHandoff:
    'reads and strictly validates the engine-issued retired-deployment handoff file from DEVKIT_RETIRED_DEPLOYMENT_HANDOFF',
  verifyRetiredDeploymentHandoff:
    're-verifies a parsed retired-deployment handoff directly against the target node before accepting offline predecessor evidence',
  resolveDeploymentPredecessorCommit:
    'resolves the predecessor release commit for consumer source gates from live HTTP or a node-verified retired-deployment handoff',
  probeRetiredDeploymentHandoff:
    'probes the target node for a verified retired-deployment handoff so local gates and custom scripts can verify fixes during planned retirement',
  withMaterializedRetiredHandoff:
    'materializes a verified retired-deployment handoff in a 0o700 scratch directory as a 0o600 file scoped to the gated repository root and removes it in finally',
  HostAppsProfile: TYPE_BESIDE,
  AdapterMigrationSafety:
    'the type a public function takes: databaseDeploymentStrategy asks for what an adapter reports of a migration, so a project can write its own',
  MigrationSafetyEvidence: TYPE_BESIDE,
  PrivateRuntimeEnvironment: TYPE_BESIDE,
  readPrivateRuntimeEnvironment:
    'a project that drives a supervisor itself reads its private runtime file once, with the checks a release applies, and passes the snapshot to the activation',
  MixedGenerationLifecycleEvidence: TYPE_BESIDE,
  NodeIdentity: TYPE_BESIDE,
  NodeReleaseLiveLogReadResult: TYPE_BESIDE,
  NodeReleaseLogReadResult: TYPE_BESIDE,
  NodeReleaseObservationPage: TYPE_BESIDE,
  NodeReleaseReceiptReadResult: TYPE_BESIDE,
  NodeReleaseObservationEvent: TYPE_BESIDE,
  NodeReleaseSourceEvent: TYPE_BESIDE,
  ProductReleaseDeclaration: TYPE_BESIDE,
  PublicationCoordinationEvidence: TYPE_BESIDE,
  PublicationRunsPage: TYPE_BESIDE,
  ReleaseIntentEvidence: TYPE_BESIDE,
  ReleaseWorkItemReference: TYPE_BESIDE,
  ReleaseLifecycleEventPayload: TYPE_BESIDE,
  ReleaseLifecycleTopic: TYPE_BESIDE,
  ReleaseLogArtifactReadResult: TYPE_BESIDE,
  ReleaseLogArtifactSlice: TYPE_BESIDE,
  ReleaseObservationIdentity: TYPE_BESIDE,
  DeploymentRouteLoggingPolicy: CONSUMER_SCAN,
  ReleaseVerificationOperation: TYPE_BESIDE,
  ReleaseVerification: TYPE_BESIDE,
  ReleaseVerifiedEventV4Payload: TYPE_BESIDE,
  ReleaseVerifiedEventV4: TYPE_BESIDE,
  RuntimeAction: TYPE_BESIDE,
  RuntimeEdge: TYPE_BESIDE,
  RuntimeRepository: TYPE_BESIDE,
  RuntimeCapability: TYPE_BESIDE,
  RuntimeGeneration: TYPE_BESIDE,
  NodeIdentityLineagePage: TYPE_BESIDE,
  NodeIdentityLineagePageSchema: RESTORED,
  NodeReleaseObservationEventSchema: RESTORED,
  NodeReleaseSourceEventSchema: RESTORED,
  publishApplicationStopReadyEvidence: APPLICATION_EVIDENCE,
  recoverDatabaseMaintenance: REQUESTED,
  Pm2MaintenanceQuiescence: REQUESTED,
  Pm2MaintenanceQuiescenceSchema: REQUESTED,
  Pm2PredecessorReplacementEvidence: REQUESTED,
  Pm2PredecessorReplacementEvidenceSchema: REQUESTED,
  Pm2PredecessorReplacementProbe: REQUESTED,
  Pm2PredecessorReplacementProbeSchema: REQUESTED,
  Pm2PredecessorReplacementRequest: REQUESTED,
  Pm2PredecessorReplacementRequestSchema: REQUESTED,
  Pm2PredecessorReplacementRequestsSchema: REQUESTED,
  capturePm2PredecessorReplacement: REQUESTED,
  prepareDeploymentCandidate: REQUESTED,
  PreparedProductRelease: REQUESTED,
  PreparedProductReleaseSchema: null,
  PredecessorStopPolicyAdoption: REQUESTED,
  PredecessorStopPolicyAdoptionSchema: REQUESTED,
  ProcessActivationEvidence: REQUESTED,
  ProcessActivationProgress: REQUESTED,
  ProcessActivationProgressSchema: REQUESTED,
  ProcessPredecessorRetirement: REQUESTED,
  ProcessPredecessorRetirementSchema: REQUESTED,
  ProcessStopEvidence: REQUESTED,
  ProcessStopEvidenceSchema: REQUESTED,
  RuntimePublicationEvidence: REQUESTED,
  RuntimePublicationEvidenceSchema: REQUESTED,
  StopExitPolicy: REQUESTED,
  StopExitPolicySchema: REQUESTED,
  ComponentPublicationSchema: REQUESTED,
  ComponentReleasePlanSchema: REQUESTED,
  ComponentSelectionRefusal: REQUESTED,
  ComponentSelectionSchema: REQUESTED,
  NodeRouteDomainPolicy: REQUESTED,
  NodeRouteDomainPolicySchema: REQUESTED,
  NodeRouteLock: REQUESTED,
  NodeRouteProxyPolicy: REQUESTED,
  NodeRouteProxyPolicySchema: REQUESTED,
  RequestedComponentsSchema: REQUESTED,
  CalendarVersionSchema: CONSUMER_SCAN,
  CandidateBytes: REQUESTED,
  CandidateBytesDifference: REQUESTED,
  CandidateBytesSchema: REQUESTED,
  CandidateBytesVerdict: REQUESTED,
  ComponentGraphSchema: null,
  DatabaseMaintenanceRecoveryValidationSchema: CONSUMER_SCAN,
  DatabaseMaintenanceUnchangedValidationSchema:
    'projects validate the complete protected-state proof returned by maintenance.verifyUnchanged before restoring a serving predecessor',
  DatabaseMaintenanceOperatorValidationSchema:
    'projects authenticate an explicit owner-authorized external restoration without claiming database equality',
  DeploymentRootRegistrySchema: CONSUMER_SCAN,
  HostAppsPm2Observation:
    'Typed PM2 observation for external adapters that implement the bounded owner reader.',
  HostAppsPm2ObservationSchema:
    'Canonical validation of PM2 metadata and bounded diagnostics for external readers.',
  HostAppsProfileSchema: CONSUMER_SCAN,
  Pm2ManagerScope:
    'Canonical scope/UID used by public PM2 process instances and profile declarations.',
  Pm2ManagerScopeSchema:
    'Consumers validate exact PM2 manager ownership with the owning SDK schema.',
  MigrationSafetyEvidenceSchema: CONSUMER_SCAN,
  MixedGenerationLifecycleEvidenceSchema: null,
  MixedGenerationRestartProof: null,
  NodeIdentitySchema: CONSUMER_SCAN,
  NodeReleaseLiveLogReadResultSchema: RESTORED,
  NodeReleaseLogReadResultSchema: RESTORED,
  NodeReleaseObservationPageSchema: RESTORED,
  NodeReleaseSourceEvidence: 'Source-proof type for external observation readers.',
  NodeReleaseSourceEvidenceSchema:
    'Source-proof validation for external observation readers.',
  NodeSourceEvidenceVerdict: 'Verdict type of the one source-evidence verifier.',
  ObservationSourceEvidence:
    'Complete owner record evidence for external observation readers.',
  ObservationSourceEvidenceSchema:
    'Owner record evidence validation for external observation readers.',
  Pm2ObservationFailure:
    'Safe typed PM2 refusal diagnostics for external observation consumers.',
  Pm2ObservationFailureSchema:
    'Canonical validation of bounded PM2 failure diagnostics for external consumers.',
  observationSourceDigest:
    'Independent complete owner record hashing for external observation readers.',
  NodeReleaseReceiptReadResultSchema: RESTORED,
  ProcessActivationEvidenceSchema: RESTORED,
  ProductReleaseDeclarationSchema: CONSUMER_SCAN,
  ProductionRuntimeTarget: CONSUMER_SCAN,
  PublicationCoordinationEvidenceSchema: RESTORED,
  PublicationRunDeclaration: CONSUMER_SCAN,
  PublicationRunsPageSchema: RESTORED,
  ReleaseAvailabilityPolicy: CONSUMER_SCAN,
  ReleaseAvailabilityPolicySchema: CONSUMER_SCAN,
  ReleaseAvailabilityVerdict: CONSUMER_SCAN,
  ReleaseBuildInputContext: CONSUMER_SCAN,
  ReleaseCommandResult: null,
  ReleaseCommandResultSchema: CONSUMER_SCAN,
  ReleaseContentCapability: CONSUMER_SCAN,
  ReleaseContent: REQUESTED,
  ReleaseContentDeclaration: REQUESTED,
  ReleaseContentDeclarationSchema: REQUESTED,
  ReleaseContentSchema: REQUESTED,
  ReleaseUnitContent: REQUESTED,
  ReleaseUnitContentSchema: REQUESTED,
  readProductReleaseContent: REQUESTED,
  readReleaseContent: REQUESTED,
  ReleaseDatabaseAdapter: CONSUMER_SCAN,
  ReleaseDatabaseCapability: CONSUMER_SCAN,
  ReleaseDatabaseInspectionContext: CONSUMER_SCAN,
  ReleaseGateCommand: CONSUMER_SCAN,
  ReleaseHostRequirement: CONSUMER_SCAN,
  ReleaseIntentEvidenceSchema: RESTORED,
  ReleaseLifecycleEventPayloadSchema: RESTORED,
  ReleaseLifecycleTopicSchema: RESTORED,
  ReleaseLogArtifactReadResultSchema: null,
  ReleaseLogArtifactSliceSchema: null,
  ReleaseObservationIdentitySchema: RESTORED,
  ReleaseProbe: null,
  ReleaseProbeContext: CONSUMER_SCAN,
  ReleaseProcessSnapshot: CONSUMER_SCAN,
  ReleaseProcessSnapshotSchema: RESTORED,
  ReleaseProcessSupervisor: CONSUMER_SCAN,
  ReleaseProject: CONSUMER_SCAN,
  ReleaseSeedInspectionContext: CONSUMER_SCAN,
  ReleaseSeedState: CONSUMER_SCAN,
  ReleaseVerificationOperationSchema: null,
  ReleaseVerificationSchema: CONSUMER_SCAN,
  ReleaseVerifiedEventV4PayloadSchema: RESTORED,
  ReleaseVerifiedEventV4Schema: RESTORED,
  ReleaseWorkItemReferenceSchema: null,
  RunEnvelopeManager: null,
  RunEnvelopePolicy: RESTORED,
  RunEnvelopePolicySchema: RESTORED,
  RunEnvelopeProbe: RESTORED,
  RunEnvelopeResolution: RESTORED,
  RunScopeStop: null,
  RuntimeActionSchema: CONSUMER_SCAN,
  RuntimeAttribution: RESTORED,
  RuntimeAttributionSchema: RESTORED,
  RuntimeRepositorySchema: null,
  RuntimeCapabilitySchema: RESTORED,
  RuntimeDefinition: null,
  RuntimeDefinitionSchema: CONSUMER_SCAN,
  RuntimeEdgeSchema: RESTORED,
  RuntimeGenerationSchema: CONSUMER_SCAN,
  RuntimeOperation: RESTORED,
  RuntimeOperationSchema: RESTORED,
  RuntimeOwnerRefusalError: RESTORED,
  RuntimeResource: RESTORED,
  RuntimeResourceSchema: RESTORED,
  RuntimeTransitionPreview: RESTORED,
  admitRun: CONSUMER_SCAN,
  adoptManagedApplicationRelease: null,
  analyzeReleaseImpact: CONSUMER_SCAN,
  appendPublicationEvent: CONSUMER_SCAN,
  assertArtifactRootSafe: CONSUMER_SCAN,
  assertProductReleaseTag: CONSUMER_SCAN,
  assertReleaseProcessBindingEnvironment: CONSUMER_SCAN,
  bindReleaseIntentEvidence: RESTORED,
  buildReleaseArtifact: null,
  compareProductVersions: CONSUMER_SCAN,
  compareWithCandidate: null,
  computeReleaseIdentity: RESTORED,
  createActivationSetIdentity: RESTORED,
  createChromiumPageProbe: null,
  ReleaseProgressEventSchema:
    'a release watcher validates each line of the release-progress/v1 stream against the published schema',
  ReleaseProgressEvent: TYPE_BESIDE,
  RELEASE_PROGRESS_SCHEMA:
    'a release watcher recognises the stream version it reads without hard-coding the literal',
  RELEASE_PROGRESS_HEARTBEAT_MS:
    'a release watcher judges a silent stream against the heartbeat period the operator promises',
  defaultReleaseProgressFile:
    'a release watcher that chose the invocation id finds the stream without parsing the first output line',
  createCorsProbe: CONSUMER_SCAN,
  createHttpProbe: null,
  createJsonProbe: null,
  readProbeJson: null,
  ReleaseProbeFailure: null,
  ReleaseProbeFailureKind: SIGNATURE_TYPE,
  semanticProbeFailure: null,
  transientReadinessFailure: null,
  transientTransportFailure: null,
  createMixedGenerationConformanceReceipt: null,
  createNextAssetProbe: CONSUMER_SCAN,
  createPm2RuntimeAdapter: CONSUMER_SCAN,
  createProductionRuntimeManifest: CONSUMER_SCAN,
  createRuntimeExternalCloseOwner: RESTORED,
  createRuntimeGeneration: CONSUMER_SCAN,
  createRuntimeOwnerWireClient: null,
  createSocketIoProbe: null,
  createStaticSiteProbe: null,
  createTelegramProbe: CONSUMER_SCAN,
  databaseDeploymentStrategy: CONSUMER_SCAN,
  defaultPublicationRoot: CONSUMER_SCAN,
  defineManagedApplicationRelease: null,
  defineStaticSiteRelease: null,
  StaticSiteRelease: TYPE_BESIDE,
  defineReleaseDeployConfig: null,
  defineReleaseProject: null,
  defineWorkspacePrepareCache: CONSUMER_SCAN,
  describeRunAdmission:
    'the line an operator reads for the answer of nodeRunAdmission: a caller prints the node’s refusal in the node’s words',
  describeRunEnvelope:
    'the line an operator reads for the answer of nodeRunEnvelope: a caller prints what the node can and cannot impose in the node’s words',
  describeRunScopeStop: null,
  envelopedRunCommand: CONSUMER_SCAN,
  executeEveryReleaseGate: CONSUMER_SCAN,
  executeReleaseGates: CONSUMER_SCAN,
  getReleaseEnvironment: CONSUMER_SCAN,
  getReleaseProcessBindingEnvironment: CONSUMER_SCAN,
  getReleaseProcessEnvironment: CONSUMER_SCAN,
  hostAppsPlatformPaths: null,
  initializeProductReleaseRegistry: CONSUMER_SCAN,
  inspectProductRelease: CONSUMER_SCAN,
  inspectProductReleaseReadiness: CONSUMER_SCAN,
  installHostApps: null,
  nodeRunAdmission:
    'the process-slot level of the shared run admission, for an owner that holds the envelope lifetime itself',
  GrantedNodeRun: SIGNATURE_TYPE,
  HeldNodeRun: null,
  heldNodeRun: null,
  NodeRunPlace: null,
  NodeRunWait: null,
  RunScope: null,
  runInNodePlace:
    'the library half of devkit-run: a project runs one command as one admitted run of the node from its own script',
  httpAvailabilityMeasurement: null,
  sampleHttpTargets:
    'the sample behind httpAvailabilityMeasurement, for a project that reads the same health between releases',
  HttpAvailabilityTarget: SIGNATURE_TYPE,
  admitScriptRun:
    'the script half of devkit-run: a heavy package script runs itself again in the node place unless it holds one, instead of a copy in each product',
  runNodeRunCommand: null,
  withNodeRunPlace: null,
  ownCgroup: null,
  planCalendarVersion: null,
  planComponentRelease: CONSUMER_SCAN,
  publishProductRelease: CONSUMER_SCAN,
  readCompatibleProcessStartTime: null,
  readPublicationRuns: CONSUMER_SCAN,
  readReleasePlacements: CONSUMER_SCAN,
  readReleaseTerminalResult: null,
  readRunAdmissions: RESTORED,
  readRunWaiters:
    'a reader of the node shows the runs standing in line for its run place, beside the holders readRunAdmissions names',
  RunWaiter: TYPE_BESIDE,
  runQueueFile:
    'the file a reader that does not import the package reads the line from, beside run-admissions.json',
  orderRunWaiters:
    'a reader that holds the line in its own hands puts it in the order the place is given in',
  defineDesktopRelease:
    'a project declares its Mac application and runs desktop prepare, verify, smoke and publish from its runner',
  DesktopRelease: TYPE_BESIDE,
  DesktopReleaseInput: TYPE_BESIDE,
  DesktopBuildCommand: TYPE_BESIDE,
  DesktopBuildRequest: TYPE_BESIDE,
  DesktopSmokeCommand: TYPE_BESIDE,
  DesktopSmokeRequest: TYPE_BESIDE,
  DesktopReleaseHost: SIGNATURE_TYPE,
  DesktopStep: SIGNATURE_TYPE,
  DesktopStepResult: SIGNATURE_TYPE,
  DesktopStepRunner: SIGNATURE_TYPE,
  OFFLINE_SANDBOX_PROFILE:
    'the canonical macOS sandbox-exec profile for running a desktop application offline without copying it into consumer scripts',
  offlineSandboxArgv:
    'wraps any command in macOS sandbox-exec under the canonical offline profile for local consumer smoke checks',
  assertOfflineProfileHolds:
    'proves on this Mac that the offline sandbox profile refuses outbound traffic and preserves loopback outside desktop prepare',
  PreparedDesktopUpdate: TYPE_BESIDE,
  PreparedDesktopUpdateDelivery: TYPE_BESIDE,
  PreparedDesktopUpdateSchema:
    'a project publisher reads the prepared-update.json receipt the desktop command writes',
  prepareDesktopUpdate:
    'a project declares its Mac application and runs desktop prepare, verify, smoke and publish from its runner',
  verifyDesktopApplication:
    'a project declares its Mac application and runs desktop prepare, verify, smoke and publish from its runner',
  smokeDesktopApplication:
    'a project runs its declared offline smoke over any built or unpacked .app bundle outside desktop prepare without writing a receipt',
  publishPreparedDesktopUpdate:
    'a project declares its Mac application and runs desktop prepare, verify, smoke and publish from its runner',
  loadPreparedDesktopUpdate:
    'a project publisher re-hashes a prepared package against its receipt before it uploads',
  tauriUpdateManifest:
    'a channel that serves a static file publishes the latest.json Tauri updater reads',
  recordCandidateBytes: null,
  recoverDeploymentReservations: null,
  recoverServingDeploymentReservations: null,
  releaseDeployConfigOf: CONSUMER_SCAN,
  releaseRun: CONSUMER_SCAN,
  releaseSloVerdict: CONSUMER_SCAN,
  renderDeploymentRouteFragment: CONSUMER_SCAN,
  resolveNodeBinding: CONSUMER_SCAN,
  resolveReleaseObservationIdentity: CONSUMER_SCAN,
  resolveReleasePlannedStages: CONSUMER_SCAN,
  resolveRunEnvelope: RESTORED,
  runManagedApplicationFirstHostCommand: null,
  runReleaseProjectCommand: null,
  sameProcessStartTime: RESTORED,
  sealReleaseIntentDeclaration: null,
  sealReleaseWorkItemTransition: RESTORED,
  stopRunEnvelopeScope: null,
  summarizeAvailabilitySamples: CONSUMER_SCAN,
  wireServiceFailureOf: RESTORED,
  withNodeRouteReloadLock: null,
  /* Artifact delivery: pack once, verify the identity, deploy the verified bytes. */
  ArtifactIdentity: ARTIFACT_DELIVERY,
  DeployRequest: ARTIFACT_DELIVERY,
  DeployRequestSchema: ARTIFACT_DELIVERY,
  ReleaseDeployArtifact: ARTIFACT_DELIVERY,
  computeArtifactIdentity: ARTIFACT_DELIVERY,
  deployProject: ARTIFACT_DELIVERY,
  packReleaseArtifact: null,
  resolveRequestedPlan: ARTIFACT_DELIVERY,
  verifyNodeSourceEvidence: null,
  verifyReleaseArtifact: ARTIFACT_DELIVERY,
  withBuildResources: ARTIFACT_DELIVERY,
  /* Execution capability: asked before a write, answered the same way after it. */
  ExecutionCapability: EXECUTION_CAPABILITY,
  ExecutionCapabilitySchema: EXECUTION_CAPABILITY,
  NodeExecutionCapability: EXECUTION_CAPABILITY,
  NodeExecutionCapabilitySchema: EXECUTION_CAPABILITY,
  ExecutionHost: EXECUTION_CAPABILITY,
  describeExecutionCapability: EXECUTION_CAPABILITY,
  readExecutionCapability: EXECUTION_CAPABILITY,
  readNodeExecutionCapability: EXECUTION_CAPABILITY,
  /* CLI/MCP artifact distribution channel: lag gate, isolated publication and delivery probe. */
  ArtifactAssetMeasurement: SIGNATURE_TYPE,
  ArtifactChannelAction: SIGNATURE_TYPE,
  ArtifactChannelActionInput: SIGNATURE_TYPE,
  ArtifactChannelPublication: SIGNATURE_TYPE,
  ArtifactDeliveryProblemsInput: SIGNATURE_TYPE,
  ArtifactGateChannelResult: SIGNATURE_TYPE,
  ArtifactGateResult: SIGNATURE_TYPE,
  ArtifactPublicationCommandInput: SIGNATURE_TYPE,
  ArtifactPublicationVerdict: SIGNATURE_TYPE,
  ArtifactPublicationVerdictInput: SIGNATURE_TYPE,
  ArtifactPublishContext: SIGNATURE_TYPE,
  ArtifactSecretFile: SIGNATURE_TYPE,
  ArtifactUnpublishedPreset: SIGNATURE_TYPE,
  ArtifactUnpublishedState: SIGNATURE_TYPE,
  ArtifactUnpublishedStateInput: SIGNATURE_TYPE,
  ArtifactVersionSnapshot: SIGNATURE_TYPE,
  ChangedPathsSinceOptions: SIGNATURE_TYPE,
  CreateArtifactDeliveryProbeInput: SIGNATURE_TYPE,
  MeasureArtifactAssetOptions: SIGNATURE_TYPE,
  PublishArtifactOptions: SIGNATURE_TYPE,
  PublishDeployedArtifactOptions: SIGNATURE_TYPE,
  ReadPublishedArtifactOptions: SIGNATURE_TYPE,
  ReleaseArtifactChannel: SIGNATURE_TYPE,
  RunArtifactPublicationGateOptions: SIGNATURE_TYPE,
  VerifyArtifactDeliveryInput: SIGNATURE_TYPE,
  artifactChannelAction:
    'pure post-activation publication decision for CLI/MCP artifact distribution channels',
  artifactDeliveryProblems:
    'pure integrity and archive delivery inspection over a CLI build manifest and measured assets',
  artifactPublicationVerdict:
    'pure publication lag gate verdict comparing candidate, deployed and published artifact versions',
  assertOwnerOnlyFile:
    'validates that a secret file is an absolute regular file with zero group and other permissions',
  changedPathsSince:
    'lists staged, unstaged and untracked non-ignored shipping source changes since a commit without touching the Git index',
  componentShippingPaths:
    'derives transitive shipping source paths for a component from its component graph declaration',
  createArtifactDeliveryProbe:
    'public-phase release probe that publishes on activation when configured and verifies live artifact delivery',
  defineReleaseArtifactChannel:
    'validates a CLI/MCP artifact distribution channel declaration for gate, publish and probe stages',
  measureArtifactAsset:
    'reads HTTP status, content type and opening magic bytes of a downloadable artifact archive',
  publishArtifactFromRepository:
    'publishes an artifact from an isolated repository clone at the release SHA with declared environment and owner-only secrets',
  publishDeployedArtifact:
    'publishes a deployed commit to its artifact channel when behind and confirms the live manifest advances',
  readOwnerOnlySecret:
    'reads a non-empty secret value from an owner-only regular file after permission and symlink checks',
  readPublishedArtifact:
    'fetches and parses a published CLI/MCP manifest with stitchkit/cli schema validation',
  runArtifactPublicationGate:
    'runs the artifact publication lag gate across one or more declared channels and fails closed on errors',
  verifyArtifactDelivery:
    'verifies live HTTP delivery of a published artifact manifest and every archive it advertises',
  /* Release actor, observability, changelog summaries, work items and availability policy. */
  parseReleaseActorSpec:
    'parses an operator or CI --actor specification into a validated ReleaseActor',
  ReleaseActor: TYPE_BESIDE,
  ReleaseActorSchema:
    'validates structured initiator identity across deploy, rollback and publication records',
  ReleaseAttemptNumber: TYPE_BESIDE,
  ReleaseAttemptNumberSchema:
    'validates consecutive attempt counters on release and publication journals',
  MuxSessionActorInfo: SIGNATURE_TYPE,
  resolveReleaseActor:
    'resolves ReleaseActor deterministically from explicit input, environment, session file, CI or interactive TTY',
  resolveReleaseActorAsync:
    'resolves ReleaseActor with bounded local stitchmux whois enrichment when running inside a managed session',
  ReleaseMigrationsAudit: TYPE_BESIDE,
  ReleaseMigrationsAuditSchema:
    'validates structured database migration audits distinguishing applied, none, not-applicable and not-measured',
  ReleaseOperationCommand: TYPE_BESIDE,
  ReleaseOperationCommandSchema:
    'validates whether a release lifecycle or verified record is a deploy or a rollback',
  ReleaseOperatorTiming: TYPE_BESIDE,
  ReleaseOperatorTimingSchema:
    'validates operator pre-launch timing passed from operator orchestration into node release records',
  ReleaseTimingBreakdown: TYPE_BESIDE,
  ReleaseTimingBreakdownSchema:
    'validates non-overlapping deploy-only vs full-pipeline timing breakdowns on release records',
  AvailabilityPolicySubject: TYPE_BESIDE,
  AvailabilityPolicySubjectSchema:
    'validates availability-policy inspection inputs shared between release:check and devkit-doctor',
  AvailabilityPolicyVerdict: TYPE_BESIDE,
  AvailabilityPolicyVerdictSchema:
    'validates availability-policy verdicts shared between release:check and devkit-doctor',
  inspectAvailabilityMeasurementPolicy:
    'judges availability measurement and switching strategy policy for HTTP services and background workers',
  CHANGELOG_SUMMARY_MAX_CHARS:
    'maximum length of the single-paragraph changelog summary required above version bullets',
  CHANGELOG_SUMMARY_MIN_CHARS:
    'minimum length of the single-paragraph changelog summary required above version bullets',
  ChangelogSummaryIssueCode: TYPE_BESIDE,
  ChangelogSummaryIssueCodeSchema:
    'validates machine-readable failure codes for changelog summary inspection',
  ChangelogSummaryValidation: TYPE_BESIDE,
  ChangelogSummaryValidationSchema:
    'validates changelog summary inspection outcomes across linters and release preflights',
  extractChangelogSummary:
    'extracts the optional single summary paragraph above the bullet list of a changelog section',
  ReleaseSummaryPolicy: TYPE_BESIDE,
  ReleaseSummaryPolicySchema:
    'validates per-unit changelog summary enforcement policy (required or optional)',
  validateChangelogSummary:
    'validates a changelog summary paragraph against length, newline and plain-text constraints',
  collectAutoReleaseIntent:
    'seals an auto-collected V2 release intent from tasks closed between the previous and target release',
  collectClosedWorkItems:
    'collects closed backlog tasks for a release window from the repository or its companion workspace',
  CollectedWorkItemsResult: SIGNATURE_TYPE,
  /* Public Keep a Changelog 2.0.0 validation and relative-link rewriting. */
  DEFAULT_BULLET_LENGTH_SOFT_LIMIT:
    'default headline length soft-warning limit for public changelog top-level bullets',
  PUBLIC_CHANGELOG_SECTION_HEADINGS:
    'canonical Keep a Changelog 2.0.0 section headings ordered by urgency',
  PublicChangelogSectionHeading: TYPE_BESIDE,
  PublicChangelogSectionHeadingSchema:
    'validates canonical Keep a Changelog 2.0.0 section heading names',
  PublicChangelogSeverity: TYPE_BESIDE,
  PublicChangelogSeveritySchema:
    'validates public changelog finding severities (error or warning)',
  PublicChangelogFinding: TYPE_BESIDE,
  PublicChangelogFindingSchema:
    'validates structured findings returned by public changelog validation and extra rules',
  PublicChangelogRelativeLink: TYPE_BESIDE,
  PublicChangelogRelativeLinkSchema:
    'validates extracted relative markdown links from changelog sections',
  PublicChangelogBulletItem: TYPE_BESIDE,
  PublicChangelogBulletItemSchema:
    'validates parsed top-level bullet items inside changelog sections for rule extensions',
  PublicChangelogSubsection: TYPE_BESIDE,
  PublicChangelogSubsectionSchema:
    'validates parsed Keep a Changelog subsections passed to custom rule extensions',
  PublicChangelogBreakingMarker: TYPE_BESIDE,
  PublicChangelogBreakingMarkerSchema:
    'validates detected breaking-change markers for SemVer version calibre enforcement',
  PublicChangelogRuleContext: TYPE_BESIDE,
  PublicChangelogRuleContextSchema:
    'validates the structured context passed to consumer public-changelog extraRules',
  PublicChangelogPolicy: TYPE_BESIDE,
  PublicChangelogPolicySchema:
    'validates configurable public-changelog validation policy options',
  PublicChangelogValidation: TYPE_BESIDE,
  PublicChangelogValidationSchema:
    'validates the complete outcome of validating a public changelog version section',
  PublicChangelogRule: SIGNATURE_TYPE,
  AsyncPublicChangelogRule: SIGNATURE_TYPE,
  ValidatePublicChangelogSectionInput: SIGNATURE_TYPE,
  RewriteChangelogRelativeLinksOptions: SIGNATURE_TYPE,
  RelativePathResolution: SIGNATURE_TYPE,
  resolveChangelogRelativePath:
    'resolves a changelog relative markdown link target against its base directory without escaping the repository root',
  extractChangelogRelativeLinks:
    'extracts relative markdown links from a changelog section outside code fences and inline code spans',
  rewriteChangelogRelativeLinks:
    'rewrites relative markdown links in a changelog section to tag-pinned forge blob URLs',
  validatePublicChangelogSection:
    'validates a public changelog version section against Keep a Changelog 2.0.0, SemVer calibre, summary and custom rules',
  /* Unary live-log reader, publication cursor and pure synchronous receipt verifier. */
  createNodeReleaseLiveLogReader:
    'creates a bounded unary reader over live release stage logs for resident node observation',
  NodeReleaseLiveLogReadInput: TYPE_BESIDE,
  NodeReleaseLiveLogReadInputSchema:
    'validates unary live-log read requests by reference, cursor and byte/line bounds',
  PublicationCursor: TYPE_BESIDE,
  PublicationCursorSchema:
    'validates v1 journal cursors and v2 digest-anchored publication pagination checkpoints',
  ReleaseVerifiedEventV2: TYPE_BESIDE,
  ReleaseVerifiedEventV2Schema:
    'validates historical release.verified/v2 events during receipt evidence verification',
  ReleaseVerifiedEventV3: TYPE_BESIDE,
  ReleaseVerifiedEventV3Schema:
    'validates historical release.verified/v3 events during receipt evidence verification',
  ReleaseVerifiedEventAny: TYPE_BESIDE,
  ReleaseVerifiedEventAnySchema:
    'validates release.verified/v2, v3 and v4 events accepted by verifyReleaseReceiptEvidence',
  ReleaseReceiptEvidenceRefusalCode: TYPE_BESIDE,
  ReleaseReceiptEvidenceRefusalCodeSchema:
    'validates exact refusal codes returned by verifyReleaseReceiptEvidence',
  ReleaseReceiptEvidenceVerdict: TYPE_BESIDE,
  ReleaseReceiptEvidenceVerdictSchema:
    'validates the verified or refused outcome of verifyReleaseReceiptEvidence',
  VerifyReleaseReceiptEvidenceInput: SIGNATURE_TYPE,
  verifyReleaseReceiptEvidence: null,
  verifyReleaseReceiptEvidenceWeb:
    'verifies a release receipt payload against its verified release event using Web Crypto SHA-256',
  /* Role presets and declarative release profile loader. */
  BunApiRoleInput: TYPE_BESIDE,
  BunApiRoleInputSchema:
    'validates input options for the bunApiRole managed-application role preset',
  bunApiRole:
    'builds a managed-application role declaration for a Bun HTTP API service with selective component boundaries',
  NextAppRoleInput: TYPE_BESIDE,
  NextAppRoleInputSchema:
    'validates input options for the nextAppRole managed-application role preset',
  nextAppRole:
    'builds a managed-application role declaration for a Next.js SSR application with runtime caches and PM2 stopExitPolicy',
  TelegramBotRoleInput: TYPE_BESIDE,
  TelegramBotRoleInputSchema:
    'validates input options for the telegramBotRole managed-application role preset',
  telegramBotRole:
    'builds an exclusive managed-application role declaration for a Telegram bot with explicit Telegram probe wiring',
  ReleaseDeployProfile: TYPE_BESIDE,
  ReleaseDeployProfileSchema:
    'validates standard deployment profile files loaded by loadReleaseProfile',
  ReleaseProfileContext: SIGNATURE_TYPE,
  ReleaseProfileErrorCode: SIGNATURE_TYPE,
  ReleaseProfileError:
    'typed refusal thrown by resolveReleaseProfilePath and loadReleaseProfile on missing, unreadable or invalid profiles',
  ResolveReleaseProfileOptions: SIGNATURE_TYPE,
  LoadReleaseProfileOptions: SIGNATURE_TYPE,
  releaseProfileEnvVarName:
    'derives the canonical <UPPER_SNAKE_ID>_RELEASE_PROFILE environment variable name for a release project id',
  resolveReleaseProfilePath:
    'resolves the deployment profile path across CLI flags, environment override, /etc/<id>/releases and ~/.config/<id>/releases',
  loadReleaseProfile:
    'reads and validates a deployment profile file with ReleaseDeployProfileSchema or a consumer Zod schema',
  withReleaseProfileContext:
    'runs a callback with explicit --profile and --env context bound for loadReleaseProfile without mutating process.env',
  setActiveReleaseProfileContext:
    'sets or clears the active --profile/--env context used by top-level loadReleaseProfile calls inside declaration modules',
  getActiveReleaseProfileContext:
    'reads the active --profile/--env context bound by devkit-release or withReleaseProfileContext',
  /* Typed repository-level DEV stand declaration and systemd unit renderer. */
  DevStandCommand: TYPE_BESIDE,
  DevStandCommandSchema:
    'validates a non-shell executable and argument list for a repository DEV stand role',
  DevStandDeclaration: TYPE_BESIDE,
  DevStandDeclarationInput: SIGNATURE_TYPE,
  DevStandDeclarationSchema:
    'validates a repository-level DEV stand declaration consumed by devkit-dev',
  DevStandMemoryPause: TYPE_BESIDE,
  DevStandMemoryPauseSchema:
    'validates pausable or keep release-memory policy for a repository DEV stand role',
  DevStandReadiness: TYPE_BESIDE,
  DevStandReadinessSchema:
    'validates an optional loopback HTTP readiness probe for a repository DEV stand role',
  DevStandRefusalCode: SIGNATURE_TYPE,
  DevStandRole: TYPE_BESIDE,
  DevStandRoleSchema:
    'validates a single supervised role inside a repository DEV stand declaration',
  DevStandRunnerRefusal:
    'typed refusal thrown by devkit-dev on missing declarations, ownership collisions or unsupported platforms',
  defineDevStand: null,
  resolveDevStandRoleUnit:
    'derives the canonical systemd .service unit name for a repository DEV stand role',
  DevStandOwnershipRecord: SIGNATURE_TYPE,
  parseDevStandOwnership:
    'parses the [X-StitchDevKit-DevStand] ownership section from an installed systemd unit file',
  RenderDevStandPlanInput: SIGNATURE_TYPE,
  RenderedDevStandPlan: SIGNATURE_TYPE,
  RenderedDevStandSlice: SIGNATURE_TYPE,
  RenderedDevStandUnit: SIGNATURE_TYPE,
  renderDevStandPlan:
    'renders deterministic systemd unit and slice artifacts with SHA-256 digests from a DEV stand declaration',
  renderDevStandSlice: 'renders the base systemd slice unit file for a DEV stand slice',
};

/** The `./release/` export group, with its namespace omitted from the keys. */
export const RELEASE_SUBPATHS: PublicList = {
  './adapters': null,
  './epochs': null,
  './read-only': null,
  './read-only/wire-client': null,
  './run-observation': null,
  './node-control': null,
  './probes/mcp': null,
  './artifacts': null,
  './artifacts/browser': null,
  './contracts': null,
  './library': null,
  './npm': null,
  './publication': null,
  './desktop-dev': null,
};
