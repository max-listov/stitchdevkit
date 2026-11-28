import { expect, test } from 'bun:test';
import {
  bindReleaseIntentEvidence,
  computeReleaseIdentity,
  createActivationSetIdentity,
  createRuntimeExternalCloseOwner,
  NodeReleaseLiveLogReadResultSchema,
  NodeReleaseLogReadResultSchema,
  NodeReleaseObservationPageSchema,
  NodeReleaseReceiptReadResultSchema,
  ProcessActivationEvidenceSchema,
  PublicationCoordinationEvidenceSchema,
  PublicationRunsPageSchema,
  ReleaseIntentEvidenceSchema,
  ReleaseLifecycleEventPayloadSchema,
  ReleaseLifecycleTopicSchema,
  ReleaseObservationIdentitySchema,
  ReleaseProcessSnapshotSchema,
  ReleaseVerifiedEventV4PayloadSchema,
  ReleaseVerifiedEventV4Schema,
  type RuntimeAttribution,
  RuntimeAttributionSchema,
  RuntimeCapabilitySchema,
  RuntimeEdgeSchema,
  type RuntimeOperation,
  RuntimeOperationSchema,
  RuntimeOwnerRefusalError,
  type RuntimeTransitionPreview,
  readRunAdmissions,
  sameProcessStartTime,
  sealReleaseIntentDeclaration,
  sealReleaseWorkItemTransition,
  wireServiceFailureOf,
} from 'stitchdevkit/release';
import {
  NodeJobCatalogSchema,
  RuntimeDesiredStateSchema,
  RuntimePlanSchema,
} from 'stitchdevkit/release/node-control';

/**
 * A consumer that renders or relays what a release shows reads the package's own schemas from its
 * root, never by a file of the package and never from a copy of its own.
 */
const SCHEMAS = {
  NodeReleaseObservationPageSchema,
  NodeReleaseLogReadResultSchema,
  NodeReleaseLiveLogReadResultSchema,
  NodeReleaseReceiptReadResultSchema,
  PublicationRunsPageSchema,
  PublicationCoordinationEvidenceSchema,
  ReleaseObservationIdentitySchema,
  ReleaseLifecycleTopicSchema,
  ReleaseLifecycleEventPayloadSchema,
  ReleaseVerifiedEventV4PayloadSchema,
  ReleaseVerifiedEventV4Schema,
  ReleaseProcessSnapshotSchema,
  ProcessActivationEvidenceSchema,
  ReleaseIntentEvidenceSchema,
  RuntimeOperationSchema,
  RuntimeAttributionSchema,
  RuntimeCapabilitySchema,
  RuntimeEdgeSchema,
};
const FUNCTIONS = {
  sameProcessStartTime,
  createActivationSetIdentity,
  bindReleaseIntentEvidence,
  computeReleaseIdentity,
  sealReleaseIntentDeclaration,
  sealReleaseWorkItemTransition,
  createRuntimeExternalCloseOwner,
  readRunAdmissions,
  wireServiceFailureOf,
};

test('every schema a consumer renders is a schema that parses', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    expect(typeof schema.safeParse, name).toBe('function');
  }
});

test('every function and class a consumer calls is exported from the root', () => {
  for (const [name, value] of Object.entries(FUNCTIONS)) {
    expect(typeof value, name).toBe('function');
  }
  expect(RuntimeOwnerRefusalError.prototype).toBeInstanceOf(Error);
});

test('the types of the runtime services are importable beside their schemas', () => {
  const types: [
    RuntimeOperation | null,
    RuntimeAttribution | null,
    RuntimeTransitionPreview | null,
  ] = [null, null, null];
  expect(types).toEqual([null, null, null]);
});

test('the runtime-owner subpaths a consumer imports whole modules from resolve', () => {
  for (const [name, schema] of Object.entries({
    NodeJobCatalogSchema,
    RuntimeDesiredStateSchema,
    RuntimePlanSchema,
  })) {
    expect(typeof schema.safeParse, name).toBe('function');
  }
});
