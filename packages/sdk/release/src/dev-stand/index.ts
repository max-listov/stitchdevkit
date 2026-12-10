/**
 * `stitchdevkit/release/dev-stand`: what a repository's `devkit.dev.ts` imports — the typed DEV
 * stand declaration (`defineDevStand`) and its systemd unit renderer. It reaches no other part of
 * the release, so `devkit-dev` evaluates a declaration in a few tens of milliseconds and exactly
 * once.
 */

export {
  type DevStandCommand,
  DevStandCommandSchema,
  type DevStandDeclaration,
  type DevStandDeclarationInput,
  DevStandDeclarationSchema,
  type DevStandMemoryPause,
  DevStandMemoryPauseSchema,
  type DevStandReadiness,
  DevStandReadinessSchema,
  type DevStandRefusalCode,
  type DevStandRole,
  DevStandRoleSchema,
  DevStandRunnerRefusal,
  defineDevStand,
  resolveDevStandRoleUnit,
} from './contract.ts';
export {
  type DevStandOwnershipRecord,
  parseDevStandOwnership,
} from './ownership-section.ts';
export {
  type RenderDevStandPlanInput,
  type RenderedDevStandPlan,
  type RenderedDevStandSlice,
  type RenderedDevStandUnit,
  renderDevStandPlan,
  renderDevStandSlice,
} from './render.ts';
