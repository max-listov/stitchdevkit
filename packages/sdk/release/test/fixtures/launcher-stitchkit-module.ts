import { createManagedFileBoundary } from 'stitchkit/files';

/** A module of the running DevKit that resolves StitchKit from this checkout's install. */
export function launcherBoundaryFactory(): typeof createManagedFileBoundary {
  return createManagedFileBoundary;
}
