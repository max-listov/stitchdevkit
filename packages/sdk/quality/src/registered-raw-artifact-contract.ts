import { z } from 'zod';
import { Sha256HexSchema } from '../../src/wire-primitives.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/** Subdirectory under each documentation root allowed to hold sealed raw artifacts. */
export const RAW_ARTIFACT_DIRECTORY = 'sources';

/** Exact sealed source files only. Directory declarations never grant a backlog exemption. */
export const RegisteredRawArtifactSchema = z.strictObject({
  path: RepositoryRelativePathSchema,
  sha256: Sha256HexSchema,
});
/**
 * Shared schema for a repository raw-artifact registry.
 *
 * Consumer content validators may declare directory `roots` alongside `files` in the same
 * JSON document; backlog inspection intentionally ignores `roots` and seals only exact
 * SHA-256 `files` under `<documentationRoot>/sources/<name>.md` or
 * `<documentationRoot>/sources/<slug>/<name>.md`.
 */
export const RawArtifactRegistrySchema = z.object({
  schemaVersion: z.literal(1),
  roots: z.array(z.string().min(1)).max(1_000).optional(),
  files: z.array(RegisteredRawArtifactSchema).max(10_000).optional(),
});
