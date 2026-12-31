import { z } from 'zod';

/** What the proof looks at, in the order it runs. */
const CheckIdSchema = z.enum([
  'first-install',
  'bare-terminal',
  'brief-status',
  'update',
  'repeat',
  'downgrade',
  'return',
  'changed-data',
  'damaged-file',
  'foreign-signature',
  'another-version',
  'refused-download',
  'foreign-command',
  'earlier-installation',
  'two-signatures',
  'interruption',
  'two-at-once',
  'family-installer',
]);
/** Every check of a proof, in the order it runs. */
export const PRODUCT_INSTALLER_CHECKS = CheckIdSchema.options;

const CheckSchema = z.strictObject({
  id: CheckIdSchema,
  outcome: z.enum(['passed', 'failed', 'not-run']),
  /** What was seen, for a person. */
  detail: z.string(),
  milliseconds: z.number().nonnegative(),
});
export type ProductInstallerCheck = z.infer<typeof CheckSchema>;

export const ProductInstallerProofSchema = z.strictObject({
  schema: z.literal('product-installer-proof/v1'),
  tool: z.string(),
  version: z.string(),
  olderVersion: z.string(),
  /** Every check passed; one that did not run is not a pass. */
  ok: z.boolean(),
  checks: z.array(CheckSchema),
});
export type ProductInstallerProof = z.infer<typeof ProductInstallerProofSchema>;

/** What `devkit installable seal --json` and `verify --json` print. */
const InstallableReleaseSealOutputSchema = z.strictObject({
  tool: z.string(),
  version: z.string(),
  folder: z.string(),
  /** Ids of the keys whose signatures it carries; empty when unsigned. */
  signedWith: z.array(z.string()),
});

/** What `devkit installable <subcommand> --json` prints. */
export const InstallableReleaseOutputSchema = z.union([
  InstallableReleaseSealOutputSchema,
  ProductInstallerProofSchema,
]);
