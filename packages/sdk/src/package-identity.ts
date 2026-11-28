import { z } from 'zod';

/** The one package StitchDevKit supplies: what a consumer installs, imports and records in its receipt. */
export const DEVKIT_PACKAGE_NAME = 'stitchdevkit';

export const PackageArchiveNameSchema = z
  .string()
  .regex(/^[a-z0-9._-]+\.tgz$/)
  .max(255);

/** The single canonical package name a suite and package manifest may carry. */
export const DevKitPackageNameSchema = z.literal(DEVKIT_PACKAGE_NAME);
export type DevKitPackageName = z.infer<typeof DevKitPackageNameSchema>;
