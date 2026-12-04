import type { Stats } from 'node:fs';
import { z } from 'zod';
import { fileSha256OrNull } from '../file-sha256.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { type BatchLandCheckSpec, BatchLandCheckSpecSchema } from './checks.ts';
import {
  type BatchLandManifest,
  BatchLandManifestSchema,
  type BatchLandObserver,
  BatchLandObserverSchema,
  type BatchLandRefusal,
  type BatchLandRefusalCode,
  batchRelativePathProblem,
  formatBatchLandZodIssues,
} from './contract.ts';
import type { BatchLandLockOptions } from './lock.ts';
import {
  comparePaths,
  type InspectedContainedPath,
  inspectContainedPath,
} from './paths.ts';

export interface ReplacePlan {
  readonly path: string;
  readonly livePath: string;
  readonly stagedPath: string;
  readonly liveStat: Stats;
  readonly targetMode: number;
  readonly expectedSourceSha256?: string;
}

export interface AddPlan {
  readonly path: string;
  readonly livePath: string;
  readonly stagedPath: string;
  readonly targetMode: number;
  readonly expectedSourceSha256?: string;
}

export interface RemovePlan {
  readonly path: string;
  readonly livePath: string;
  readonly liveStat: Stats;
}

export interface BatchLandPreflightResult {
  readonly replacePlans: Map<string, ReplacePlan>;
  readonly addPlans: Map<string, AddPlan>;
  readonly removePlans: RemovePlan[];
  readonly refusals: BatchLandRefusal[];
}

export interface ValidatableLandOptions {
  readonly manifest: BatchLandManifest;
  readonly observers?: readonly BatchLandObserver[];
  readonly formatCheck?: BatchLandCheckSpec;
  readonly beforeWriteChecks?: readonly BatchLandCheckSpec[];
  readonly postLandChecks?: readonly BatchLandCheckSpec[];
  readonly warnPathPrefixes?: readonly string[];
  readonly lock?: BatchLandLockOptions;
  readonly retouchDelayMs?: number;
  readonly maxRetouchAttempts?: number;
}

function normalizeWarnPrefix(raw: string): string | null {
  let cleaned = raw.trim();
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/\/+$/u, '');
  if (cleaned.length === 0) return null;
  return batchRelativePathProblem(cleaned) === null ? cleaned : null;
}

function inspectionRefusalCode(
  inspected: Exclude<InspectedContainedPath, { status: 'present' | 'absent' }>,
): BatchLandRefusalCode {
  if (inspected.status === 'symlink') return 'symlink-refused';
  if (inspected.status === 'non-regular') return 'non-regular-file';
  if (inspected.status === 'parent-not-directory') return 'parent-not-directory';
  return 'path-escapes-root';
}

/** Validate manifest schema, checks, lock bounds, prefixes and observers before touching disk. */
export function validateLandOptions(options: ValidatableLandOptions):
  | {
      readonly ok: true;
      readonly manifest: BatchLandManifest;
      readonly observers: readonly BatchLandObserver[];
      readonly beforeWriteChecks: readonly BatchLandCheckSpec[];
      readonly postLandChecks: readonly BatchLandCheckSpec[];
      readonly warnPathPrefixes: readonly string[];
    }
  | { readonly ok: false; readonly refusals: BatchLandRefusal[] } {
  const refusals: BatchLandRefusal[] = [];
  const parsedManifest = BatchLandManifestSchema.safeParse(options.manifest);
  if (!parsedManifest.success) {
    refusals.push({
      code: 'invalid-manifest',
      path: '<manifest>',
      detail: formatBatchLandZodIssues(parsedManifest.error),
    });
  }
  let extraObservers: BatchLandObserver[] = [];
  if (options.observers !== undefined) {
    const parsedObservers = z.array(BatchLandObserverSchema).safeParse(options.observers);
    if (!parsedObservers.success) {
      refusals.push({
        code: 'invalid-manifest',
        path: '<observers>',
        detail: formatBatchLandZodIssues(parsedObservers.error),
      });
    } else {
      extraObservers = parsedObservers.data;
    }
  }
  const extraBeforeChecks: BatchLandCheckSpec[] = [];
  if (options.formatCheck !== undefined) {
    const parsedFormat = BatchLandCheckSpecSchema.safeParse(options.formatCheck);
    if (!parsedFormat.success) {
      refusals.push({
        code: 'invalid-manifest',
        path: '<formatCheck>',
        detail: formatBatchLandZodIssues(parsedFormat.error),
      });
    } else {
      extraBeforeChecks.push(parsedFormat.data);
    }
  }
  if (options.beforeWriteChecks !== undefined) {
    const parsedBefore = z
      .array(BatchLandCheckSpecSchema)
      .safeParse(options.beforeWriteChecks);
    if (!parsedBefore.success) {
      refusals.push({
        code: 'invalid-manifest',
        path: '<beforeWriteChecks>',
        detail: formatBatchLandZodIssues(parsedBefore.error),
      });
    } else {
      extraBeforeChecks.push(...parsedBefore.data);
    }
  }
  let extraPostChecks: BatchLandCheckSpec[] = [];
  if (options.postLandChecks !== undefined) {
    const parsedPost = z
      .array(BatchLandCheckSpecSchema)
      .safeParse(options.postLandChecks);
    if (!parsedPost.success) {
      refusals.push({
        code: 'invalid-manifest',
        path: '<postLandChecks>',
        detail: formatBatchLandZodIssues(parsedPost.error),
      });
    } else {
      extraPostChecks = parsedPost.data;
    }
  }
  if (
    options.lock?.waitMs !== undefined &&
    (!Number.isSafeInteger(options.lock.waitMs) || options.lock.waitMs < 0)
  ) {
    refusals.push({
      code: 'invalid-manifest',
      path: '<lock>',
      detail: 'lock.waitMs must be a non-negative integer',
    });
  }
  if (
    options.retouchDelayMs !== undefined &&
    (!Number.isSafeInteger(options.retouchDelayMs) || options.retouchDelayMs < 0)
  ) {
    refusals.push({
      code: 'invalid-manifest',
      path: '<options>',
      detail: 'retouchDelayMs must be a non-negative integer',
    });
  }
  if (
    options.maxRetouchAttempts !== undefined &&
    (!Number.isSafeInteger(options.maxRetouchAttempts) || options.maxRetouchAttempts < 0)
  ) {
    refusals.push({
      code: 'invalid-manifest',
      path: '<options>',
      detail: 'maxRetouchAttempts must be a non-negative integer',
    });
  }
  const rawPrefixes = [
    ...(parsedManifest.success ? (parsedManifest.data.warnPathPrefixes ?? []) : []),
    ...(options.warnPathPrefixes ?? []),
  ];
  const normalizedPrefixes = new Set<string>();
  for (const raw of rawPrefixes) {
    const norm = normalizeWarnPrefix(raw);
    if (norm === null) {
      refusals.push({
        code: 'invalid-path',
        path: raw || '<warnPathPrefix>',
        detail: `invalid warnPathPrefix "${raw}": expected a clean checkout-relative path prefix`,
      });
    } else {
      normalizedPrefixes.add(norm);
    }
  }
  if (refusals.length > 0 || !parsedManifest.success) return { ok: false, refusals };
  return {
    ok: true,
    manifest: parsedManifest.data,
    observers: [...(parsedManifest.data.observers ?? []), ...extraObservers],
    beforeWriteChecks: [
      ...extraBeforeChecks,
      ...(parsedManifest.data.beforeWriteChecks ?? []),
    ],
    postLandChecks: [...(parsedManifest.data.postLandChecks ?? []), ...extraPostChecks],
    warnPathPrefixes: [...normalizedPrefixes].sort(comparePaths),
  };
}

async function verifyStagedSource(
  realStaged: string,
  relativePath: string,
  expectedSourceSha256: string | undefined,
  refusals: BatchLandRefusal[],
): Promise<{ readonly stagedPath: string; readonly stat: Stats } | null> {
  const inspected = await inspectContainedPath(realStaged, relativePath);
  if (inspected.status === 'absent') {
    refusals.push({
      code: 'source-missing',
      path: relativePath,
      detail: `staged file does not exist: "${relativePath}"`,
    });
    return null;
  }
  if (inspected.status !== 'present') {
    refusals.push({
      code: inspectionRefusalCode(inspected),
      path: relativePath,
      detail: `staged file "${relativePath}" refused: ${inspected.detail}`,
    });
    return null;
  }
  if (expectedSourceSha256 !== undefined) {
    const actualSha = await fileSha256OrNull(inspected.absolutePath);
    if (actualSha === null) {
      refusals.push({
        code: 'source-missing',
        path: relativePath,
        detail: `staged file vanished while hashing: "${relativePath}"`,
      });
      return null;
    }
    if (actualSha !== expectedSourceSha256) {
      refusals.push({
        code: 'source-hash-mismatch',
        path: relativePath,
        detail: `staged file "${relativePath}" changed after manifest preparation`,
        expectedSha256: expectedSourceSha256,
        actualSha256: actualSha,
      });
      return null;
    }
  }
  return { stagedPath: inspected.absolutePath, stat: inspected.stat };
}

/** Verify every replace, add and remove entry read-only before any write begins. */
export async function preflightBatch(
  realCheckout: string,
  realStaged: string,
  manifest: BatchLandManifest,
): Promise<BatchLandPreflightResult> {
  const replacePlans = new Map<string, ReplacePlan>();
  const addPlans = new Map<string, AddPlan>();
  const removePlans: RemovePlan[] = [];
  const refusals: BatchLandRefusal[] = [];

  for (const entry of manifest.replace) {
    const live = await inspectContainedPath(realCheckout, entry.path);
    let liveReady: { readonly absolutePath: string; readonly stat: Stats } | null = null;
    if (live.status === 'absent') {
      refusals.push({
        code: 'target-missing',
        path: entry.path,
        detail: `replace target does not exist in checkout: "${entry.path}"`,
      });
    } else if (live.status !== 'present') {
      refusals.push({
        code: inspectionRefusalCode(live),
        path: entry.path,
        detail: `replace target "${entry.path}" refused: ${live.detail}`,
      });
    } else {
      const actualSha = await fileSha256OrNull(live.absolutePath);
      if (actualSha === null) {
        refusals.push({
          code: 'target-missing',
          path: entry.path,
          detail: `replace target vanished while hashing: "${entry.path}"`,
        });
      } else if (actualSha !== entry.expectedSha256) {
        refusals.push({
          code: 'target-hash-mismatch',
          path: entry.path,
          detail: `live file "${entry.path}" changed after manifest preparation`,
          expectedSha256: entry.expectedSha256,
          actualSha256: actualSha,
        });
      } else {
        liveReady = { absolutePath: live.absolutePath, stat: live.stat };
      }
    }

    const stagedReady = await verifyStagedSource(
      realStaged,
      entry.path,
      entry.sourceSha256,
      refusals,
    );
    if (liveReady !== null && stagedReady !== null) {
      replacePlans.set(entry.path, {
        path: entry.path,
        livePath: liveReady.absolutePath,
        stagedPath: stagedReady.stagedPath,
        liveStat: liveReady.stat,
        targetMode: liveReady.stat.mode & 0o777,
        ...(entry.sourceSha256 === undefined
          ? {}
          : { expectedSourceSha256: entry.sourceSha256 }),
      });
    }
  }

  for (const entry of manifest.add) {
    const live = await inspectContainedPath(realCheckout, entry.path);
    let livePath: string | null = null;
    if (live.status === 'present') {
      refusals.push({
        code: 'target-already-exists',
        path: entry.path,
        detail: `add target already exists in checkout: "${entry.path}"`,
      });
    } else if (live.status === 'absent') {
      livePath = live.absolutePath;
    } else {
      refusals.push({
        code: inspectionRefusalCode(live),
        path: entry.path,
        detail: `add target "${entry.path}" refused: ${live.detail}`,
      });
    }

    const stagedReady = await verifyStagedSource(
      realStaged,
      entry.path,
      entry.sourceSha256,
      refusals,
    );
    if (livePath !== null && stagedReady !== null) {
      addPlans.set(entry.path, {
        path: entry.path,
        livePath,
        stagedPath: stagedReady.stagedPath,
        targetMode: stagedReady.stat.mode & 0o777,
        ...(entry.sourceSha256 === undefined
          ? {}
          : { expectedSourceSha256: entry.sourceSha256 }),
      });
    }
  }

  for (const entry of [...manifest.remove].sort((a, b) => comparePaths(a.path, b.path))) {
    const live = await inspectContainedPath(realCheckout, entry.path);
    if (live.status === 'absent') {
      refusals.push({
        code: 'target-missing',
        path: entry.path,
        detail: `remove target does not exist in checkout: "${entry.path}"`,
      });
      continue;
    }
    if (live.status !== 'present') {
      refusals.push({
        code: inspectionRefusalCode(live),
        path: entry.path,
        detail: `remove target "${entry.path}" refused: ${live.detail}`,
      });
      continue;
    }
    const actualSha = await fileSha256OrNull(live.absolutePath);
    if (actualSha === null) {
      refusals.push({
        code: 'target-missing',
        path: entry.path,
        detail: `remove target vanished while hashing: "${entry.path}"`,
      });
      continue;
    }
    if (actualSha !== entry.expectedSha256) {
      refusals.push({
        code: 'target-hash-mismatch',
        path: entry.path,
        detail: `remove target "${entry.path}" changed after manifest preparation`,
        expectedSha256: entry.expectedSha256,
        actualSha256: actualSha,
      });
      continue;
    }
    removePlans.push({
      path: entry.path,
      livePath: live.absolutePath,
      liveStat: live.stat,
    });
  }

  return { replacePlans, addPlans, removePlans, refusals };
}

/** Re-verify `lstat` identity of every `replace`, `add` and `remove` target immediately before commit. */
export async function reverifyTargetsBeforeCommit(
  replacePlans: ReadonlyMap<string, ReplacePlan>,
  addPlans: ReadonlyMap<string, AddPlan>,
  removePlans: readonly RemovePlan[],
): Promise<BatchLandRefusal[]> {
  const refusals: BatchLandRefusal[] = [];
  const checkOne = async (
    relativePath: string,
    livePath: string,
    expected: Stats,
  ): Promise<void> => {
    const current = await lstatOrNull(livePath);
    if (
      current === null ||
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.size !== expected.size ||
      current.mtimeMs !== expected.mtimeMs
    ) {
      refusals.push({
        code: 'target-changed-before-commit',
        path: relativePath,
        detail: `live file "${relativePath}" changed between preflight and commit`,
      });
    }
  };
  for (const plan of replacePlans.values())
    await checkOne(plan.path, plan.livePath, plan.liveStat);
  for (const plan of addPlans.values()) {
    const current = await lstatOrNull(plan.livePath);
    if (current !== null) {
      refusals.push({
        code: 'target-already-exists',
        path: plan.path,
        detail: `add target "${plan.path}" appeared between preflight and commit`,
      });
    }
  }
  for (const plan of removePlans) await checkOne(plan.path, plan.livePath, plan.liveStat);
  return refusals;
}
