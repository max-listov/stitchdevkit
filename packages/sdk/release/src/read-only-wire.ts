/** Wire-backed node observation delivery, descriptor, node surface and manifest verification. */
export {
  NODE_OBSERVATION_DESCRIPTOR,
  NODE_OBSERVATION_DESCRIPTOR_FILE,
  nodeObservationDescriptorFileIn,
} from './node/observation/descriptor.ts';
export {
  createNodeObservationWireDelivery,
  followHostAppsLogs,
  type HostAppsLogStream,
  type NodeWorktreeObservation,
  observeNodeWorktree,
} from './node/observation/wire-client.ts';
export {
  type CompatibleRuntimeManifestInventoryVerification,
  verifyCompatibleRuntimeManifestInventory,
} from './node/read/compatible-runtime-manifest-inventory.ts';
export {
  CURRENT_NODE_SURFACE,
  classifyNodeSurface,
  describeNodeSurfaceRefusal,
  type InstalledNodeSurface,
  NODE_SURFACE_BEHAVIOUR,
  type NodeSurface,
  type NodeSurfaceEnforcement,
  type NodeSurfaceRefusalReason,
  NodeSurfaceSchema,
  type NodeSurfaceVerdict,
  nodeSurfaceFile,
  type ProjectSurfaceRequirement,
  ProjectSurfaceRequirementSchema,
  publishNodeSurface,
  readInstalledNodeSurface,
  readInstalledNodeSurfaceOutcome,
} from './node/update/surface.ts';
