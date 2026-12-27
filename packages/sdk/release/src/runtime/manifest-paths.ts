import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../contract/environment.ts';
import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';

export function manifestPath(layout: ReleaseLayout): string {
  return path.join(layout.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
}

export function managedApplicationRuntimeIdentityPath(layout: ReleaseLayout): string {
  return path.join(
    layout.releaseRoot,
    MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  );
}

export function managedApplicationRuntimeIdentityBytes(
  passport: NonNullable<ProductionRuntimeManifest['managedApplicationRuntime']>,
): string {
  return `${canonicalJson(passport)}\n`;
}
