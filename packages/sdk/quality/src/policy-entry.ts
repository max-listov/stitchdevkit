/** Import boundaries, declared requirements, trace verification, owner history, raw artifacts and repository content evidence. */
export {
  type ClientSourceNameFinding,
  type ClientSourceNameFindingKind,
  ClientSourceNameFindingKindSchema,
  ClientSourceNameFindingSchema,
  type ClientSourceNamesReport,
  ClientSourceNamesReportSchema,
  type DerivedPrivateNames,
  DerivedPrivateNamesSchema,
  derivePrivateSourceNames,
  findPairedSourceCheckout,
  inspectClientSourceNames,
} from './client-source-names.ts';
export {
  type DeclaredRequirementOutcome,
  type DeclaredRequirementReport,
  describeDeclaredRequirements,
  inspectDeclaredRequirements,
  portableDeclaration,
  requirementFailure,
} from './declared-requirements.ts';
export {
  findImportBoundaryViolations,
  type ImportBoundaryViolation,
} from './import-boundary.ts';
export {
  type OwnerAcceptedHistory,
  OwnerAcceptedHistorySchema,
} from './owner-accepted-history-contract.ts';
export {
  RawArtifactRegistrySchema,
  RegisteredRawArtifactSchema,
} from './registered-raw-artifact-contract.ts';
export {
  inspectRepositoryContent,
  verifyRepositoryContentReceipt,
} from './repository-content.ts';
export {
  type RepositoryContentDeclaration,
  type RepositoryContentReceipt,
  RepositoryContentReceiptSchema,
  RepositoryEvidenceOperationSchema,
  type RepositoryOperationEvidence,
  RepositoryOperationEvidenceSchema,
} from './repository-content-contract.ts';
export {
  REPOSITORY_INSPECTION_LIMITS,
  REPOSITORY_INSPECTION_MAXIMUMS,
  type RepositoryInspectionBudget,
  RepositoryInspectionBudgetSchema,
  type RepositoryInspectionLimits,
  RepositoryInspectionLimitsSchema,
} from './repository-content-limits.ts';
export {
  type RequirementBlock,
  RequirementBlockSchema,
  type RequirementPages,
  RequirementPagesSchema,
  RequirementsIndexSchema,
  type RequirementsTraceDeclaration,
  RequirementsTraceDeclarationSchema,
  type TraceEntry,
  TraceEntrySchema,
  type TraceWorld,
} from './requirements-trace-contract.ts';
export { headingSlug } from './requirements-trace-specs.ts';
export {
  inspectRequirementsTrace,
  readTraceEntries,
} from './requirements-trace-world.ts';
export {
  type ImportBoundaryOptions,
  ImportBoundaryOptionsSchema,
  type VirtualModuleDeclaration,
  VirtualModuleDeclarationSchema,
} from './virtual-module-contract.ts';
