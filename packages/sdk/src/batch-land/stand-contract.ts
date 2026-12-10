import { z } from 'zod';
import { absolutePath } from '../absolute-path.ts';
import { type BatchLandWarning, BatchRelativePathSchema } from './contract.ts';
import { comparePaths } from './paths.ts';

/** Repository-relative declaration listing dev stands whose restart paths `devkit-land` reads. */
export const DEV_STAND_DECLARATION_FILE = '.devkit/dev-stand.json';

/** Auto-discovered checkout-root desktop dev stack module when `.devkit/dev-stand.json` is absent. */
export const DESKTOP_DEV_STACK_FILE = 'devkit.desktop-dev.ts';

const JS_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const BatchLandStandRestartPathSchema = z.strictObject({
  path: BatchRelativePathSchema,
  restarts: z.string().trim().min(1, { error: 'restarts description must not be empty' }),
});
export type BatchLandStandRestartPath = z.infer<typeof BatchLandStandRestartPathSchema>;

export const BatchLandDesktopDevStandEntrySchema = z.strictObject({
  kind: z.literal('desktop-dev'),
  module: BatchRelativePathSchema,
  export: z
    .string()
    .regex(JS_IDENTIFIER_PATTERN, {
      error: 'export must be a valid JavaScript identifier',
    })
    .optional(),
  name: z.string().trim().min(1, { error: 'stand name must not be empty' }).optional(),
  restartPaths: z.array(BatchLandStandRestartPathSchema).optional(),
});
export type BatchLandDesktopDevStandEntry = z.infer<
  typeof BatchLandDesktopDevStandEntrySchema
>;

export const BatchLandStandEntrySchema = z.discriminatedUnion('kind', [
  BatchLandDesktopDevStandEntrySchema,
]);
export type BatchLandStandEntry = z.infer<typeof BatchLandStandEntrySchema>;

export const BatchLandDevStandDeclarationSchema = z
  .strictObject({
    schema: z.literal('devkit-dev-stand/v1'),
    stands: z
      .array(BatchLandStandEntrySchema)
      .min(1, { error: 'stands must declare at least one stand' }),
  })
  .superRefine((declaration, ctx) => {
    const seenStandKeys = new Set<string>();
    for (const [standIndex, stand] of declaration.stands.entries()) {
      const standKey = `${stand.kind}:${stand.module}:${stand.export ?? ''}`;
      if (seenStandKeys.has(standKey)) {
        ctx.addIssue({
          code: 'custom',
          path: ['stands', standIndex, 'module'],
          message: `duplicate stand entry for module "${stand.module}"${stand.export === undefined ? '' : ` (export "${stand.export}")`}`,
        });
      } else {
        seenStandKeys.add(standKey);
      }

      const seenRestartPaths = new Set<string>();
      for (const [pathIndex, entry] of (stand.restartPaths ?? []).entries()) {
        if (seenRestartPaths.has(entry.path)) {
          ctx.addIssue({
            code: 'custom',
            path: ['stands', standIndex, 'restartPaths', pathIndex, 'path'],
            message: `duplicate restartPath "${entry.path}"`,
          });
        } else {
          seenRestartPaths.add(entry.path);
        }
      }
    }
  });
export type BatchLandDevStandDeclaration = z.infer<
  typeof BatchLandDevStandDeclarationSchema
>;

const EvaluatedDesktopDevManagerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('launchd'), label: z.string().min(1) }),
]);

/** Validated projection of a loaded `DesktopDevStack` returned by the bounded loader subprocess. */
export const EvaluatedDesktopDevStackSchema = z.strictObject({
  repositoryRoot: absolutePath('repositoryRoot must be absolute'),
  productName: z.string().min(1),
  manager: EvaluatedDesktopDevManagerSchema,
  lockfiles: z.array(absolutePath('lockfiles entry must be absolute')),
  cargoLockFiles: z.array(absolutePath('cargoLockFiles entry must be absolute')),
  hasVite: z.boolean(),
  hasRuntime: z.boolean(),
});

/** Resolved checkout-relative restart rules derived from one declared dev stand. */
export interface ResolvedBatchLandStand {
  readonly name: string;
  readonly sourcePath: string;
  readonly groupParts: readonly string[];
  readonly lockfiles: readonly string[];
  readonly cargoLockFiles: readonly string[];
  readonly restartPaths: readonly BatchLandStandRestartPath[];
}

function findMostSpecificRestartPath(
  relativePath: string,
  restartPaths: readonly BatchLandStandRestartPath[],
): BatchLandStandRestartPath | null {
  let best: BatchLandStandRestartPath | null = null;
  for (const entry of restartPaths) {
    if (relativePath !== entry.path && !relativePath.startsWith(`${entry.path}/`)) {
      continue;
    }
    if (
      best === null ||
      entry.path.length > best.path.length ||
      (entry.path.length === best.path.length && comparePaths(entry.path, best.path) < 0)
    ) {
      best = entry;
    }
  }
  return best;
}

/**
 * Match every path in `allBatchPaths` against resolved stand restart rules.
 *
 * Emits at most one `stand-restart` warning per `(path, stand)` using highest impact priority
 * (`lockfiles` -> `cargoLockFiles` -> most-specific `restartPaths`) and returns the set of
 * covered paths so manual `--warn-prefix` rules do not duplicate stand warnings.
 */
export function collectStandRestartWarnings(
  allBatchPaths: readonly string[],
  stands: readonly ResolvedBatchLandStand[],
): {
  readonly warnings: BatchLandWarning[];
  readonly coveredPaths: ReadonlySet<string>;
} {
  if (stands.length === 0 || allBatchPaths.length === 0) {
    return { warnings: [], coveredPaths: new Set() };
  }
  const warnings: BatchLandWarning[] = [];
  const coveredPaths = new Set<string>();
  const sortedPaths = [...allBatchPaths].sort(comparePaths);

  for (const relativePath of sortedPaths) {
    for (const stand of stands) {
      if (stand.lockfiles.includes(relativePath)) {
        warnings.push({
          code: 'stand-restart',
          path: relativePath,
          detail: `restarts stand "${stand.name}" group (${stand.groupParts.join(', ')}) via declared lockfiles`,
        });
        coveredPaths.add(relativePath);
        continue;
      }
      if (stand.cargoLockFiles.includes(relativePath)) {
        warnings.push({
          code: 'stand-restart',
          path: relativePath,
          detail: `restarts stand "${stand.name}" native build (app) via declared cargoLockFiles`,
        });
        coveredPaths.add(relativePath);
        continue;
      }
      const matchedRestartPath = findMostSpecificRestartPath(
        relativePath,
        stand.restartPaths,
      );
      if (matchedRestartPath !== null) {
        warnings.push({
          code: 'stand-restart',
          path: relativePath,
          detail: `restarts stand "${stand.name}" (${matchedRestartPath.restarts}) via declared restart path "${matchedRestartPath.path}"`,
        });
        coveredPaths.add(relativePath);
      }
    }
  }

  return { warnings, coveredPaths };
}
