import path from 'node:path';
import { readBoundedRegularBytes } from '../bounded-file.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { resolveThroughExistingAncestor } from '../path-ancestor.ts';
import { zodIssueLine } from '../zod-issue-line.ts';
import { type BatchLandRefusal, batchRelativePathProblem } from './contract.ts';
import {
  comparePaths,
  type InspectedContainedPath,
  inspectContainedPath,
} from './paths.ts';
import {
  type BatchLandDesktopDevStandEntry,
  BatchLandDevStandDeclarationSchema,
  DESKTOP_DEV_STACK_FILE,
  DEV_STAND_DECLARATION_FILE,
  EvaluatedDesktopDevStackSchema,
  type ResolvedBatchLandStand,
} from './stand-contract.ts';
import {
  evaluateStandModuleSubprocess,
  resolveStandBunExecutable,
} from './stand-subprocess.ts';

const DECLARATION_MAX_BYTES = 256 * 1024;

function invalidStandRefusal(
  relativePath: string,
  detail: string,
): { readonly ok: false; readonly refusals: BatchLandRefusal[] } {
  return {
    ok: false,
    refusals: [{ code: 'stand-declaration-invalid', path: relativePath, detail }],
  };
}

async function inspectStandFile(
  realCheckout: string,
  relativePath: string,
): Promise<
  | { readonly ok: true; readonly inspected: InspectedContainedPath }
  | { readonly ok: false; readonly detail: string }
> {
  try {
    return {
      ok: true,
      inspected: await inspectContainedPath(realCheckout, relativePath),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `cannot inspect "${relativePath}": ${reason}` };
  }
}

async function discoverStandEntries(
  realCheckout: string,
): Promise<
  | { readonly ok: true; readonly entries: readonly BatchLandDesktopDevStandEntry[] }
  | { readonly ok: false; readonly refusals: BatchLandRefusal[] }
> {
  const declarationCheck = await inspectStandFile(
    realCheckout,
    DEV_STAND_DECLARATION_FILE,
  );
  if (!declarationCheck.ok) {
    return invalidStandRefusal(DEV_STAND_DECLARATION_FILE, declarationCheck.detail);
  }
  const decl = declarationCheck.inspected;
  if (decl.status === 'present') {
    let text: string;
    try {
      const rawBytes = await readBoundedRegularBytes(
        decl.absolutePath,
        DECLARATION_MAX_BYTES,
      );
      text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return invalidStandRefusal(
        DEV_STAND_DECLARATION_FILE,
        `failed to read ${DEV_STAND_DECLARATION_FILE}: ${reason}`,
      );
    }
    const parsedJson = parseJsonOrNull(text);
    if (parsedJson === null) {
      return invalidStandRefusal(
        DEV_STAND_DECLARATION_FILE,
        `${DEV_STAND_DECLARATION_FILE} is not valid JSON`,
      );
    }
    const parsed = BatchLandDevStandDeclarationSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return invalidStandRefusal(
        DEV_STAND_DECLARATION_FILE,
        `invalid ${DEV_STAND_DECLARATION_FILE}: ${zodIssueLine(parsed.error)}`,
      );
    }
    return { ok: true, entries: parsed.data.stands };
  }
  if (decl.status !== 'absent') {
    return invalidStandRefusal(
      DEV_STAND_DECLARATION_FILE,
      `refused ${DEV_STAND_DECLARATION_FILE}: ${decl.detail}`,
    );
  }

  const autoCheck = await inspectStandFile(realCheckout, DESKTOP_DEV_STACK_FILE);
  if (!autoCheck.ok) {
    return invalidStandRefusal(DESKTOP_DEV_STACK_FILE, autoCheck.detail);
  }
  if (autoCheck.inspected.status === 'present') {
    return {
      ok: true,
      entries: [{ kind: 'desktop-dev', module: DESKTOP_DEV_STACK_FILE }],
    };
  }
  if (autoCheck.inspected.status === 'absent') {
    return { ok: true, entries: [] };
  }
  return invalidStandRefusal(
    DESKTOP_DEV_STACK_FILE,
    `refused ${DESKTOP_DEV_STACK_FILE}: ${autoCheck.inspected.detail}`,
  );
}

async function toCheckoutRelativePaths(
  realCheckout: string,
  absoluteTargets: readonly string[],
): Promise<string[]> {
  const prefix = realCheckout.endsWith(path.sep)
    ? realCheckout
    : `${realCheckout}${path.sep}`;
  const collected = new Set<string>();
  for (const target of absoluteTargets) {
    let resolved: string;
    try {
      resolved = await resolveThroughExistingAncestor(target);
    } catch {
      // tolerates: broken symlink or inaccessible external path falls back to lexical containment check.
      resolved = path.resolve(target);
    }
    if (!resolved.startsWith(prefix)) continue;
    const relative = path.relative(realCheckout, resolved).split(path.sep).join('/');
    if (batchRelativePathProblem(relative) === null) {
      collected.add(relative);
    }
  }
  return [...collected].sort(comparePaths);
}

async function loadDesktopDevStand(input: {
  readonly realCheckout: string;
  readonly entry: BatchLandDesktopDevStandEntry;
  readonly bunExecutable: string;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly stand: ResolvedBatchLandStand }
  | { readonly ok: false; readonly refusal: BatchLandRefusal }
> {
  const moduleCheck = await inspectStandFile(input.realCheckout, input.entry.module);
  if (!moduleCheck.ok) {
    return {
      ok: false,
      refusal: {
        code: 'stand-declaration-invalid',
        path: input.entry.module,
        detail: moduleCheck.detail,
      },
    };
  }
  const inspected = moduleCheck.inspected;
  if (inspected.status === 'absent') {
    return {
      ok: false,
      refusal: {
        code: 'stand-declaration-invalid',
        path: input.entry.module,
        detail: `declared stand module does not exist: "${input.entry.module}"`,
      },
    };
  }
  if (inspected.status !== 'present') {
    return {
      ok: false,
      refusal: {
        code: 'stand-declaration-invalid',
        path: input.entry.module,
        detail: `declared stand module "${input.entry.module}" refused: ${inspected.detail}`,
      },
    };
  }

  const evaluated = await evaluateStandModuleSubprocess({
    realCheckout: input.realCheckout,
    relativeModulePath: input.entry.module,
    absoluteModulePath: inspected.absolutePath,
    ...(input.entry.export === undefined ? {} : { exportName: input.entry.export }),
    bunExecutable: input.bunExecutable,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!evaluated.ok) return evaluated;

  const validatedStack = EvaluatedDesktopDevStackSchema.safeParse(evaluated.rawStack);
  if (!validatedStack.success) {
    return {
      ok: false,
      refusal: {
        code: 'stand-declaration-invalid',
        path: input.entry.module,
        detail: `stand module "${input.entry.module}" did not produce a valid DesktopDevStack: ${zodIssueLine(validatedStack.error)}`,
      },
    };
  }

  const stack = validatedStack.data;
  const lockfiles = await toCheckoutRelativePaths(input.realCheckout, stack.lockfiles);
  const cargoLockFiles = await toCheckoutRelativePaths(
    input.realCheckout,
    stack.cargoLockFiles,
  );
  const groupParts = [
    'owner',
    ...(stack.hasVite ? ['Vite'] : []),
    'app',
    ...(stack.hasRuntime ? ['runtime'] : []),
  ];

  return {
    ok: true,
    stand: {
      name: input.entry.name ?? stack.productName,
      sourcePath: input.entry.module,
      groupParts,
      lockfiles,
      cargoLockFiles,
      restartPaths: [...(input.entry.restartPaths ?? [])].sort((a, b) =>
        comparePaths(a.path, b.path),
      ),
    },
  };
}

/**
 * Discover and load declared dev stands for `realCheckout`, failing closed on any unreadable,
 * symlinked, schema-invalid or unevaluable declaration. Returns an empty list with zero
 * subprocesses when neither `.devkit/dev-stand.json` nor `devkit.desktop-dev.ts` is present.
 */
export async function resolveCheckoutStandRestarts(input: {
  readonly realCheckout: string;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly stands: readonly ResolvedBatchLandStand[] }
  | { readonly ok: false; readonly refusals: BatchLandRefusal[] }
> {
  input.signal?.throwIfAborted();
  const discovered = await discoverStandEntries(input.realCheckout);
  if (!discovered.ok) return discovered;
  if (discovered.entries.length === 0) return { ok: true, stands: [] };

  const bunExecutable = await resolveStandBunExecutable();
  if (bunExecutable === null) {
    return invalidStandRefusal(
      discovered.entries[0]?.module ?? DEV_STAND_DECLARATION_FILE,
      'cannot find a bun executable to evaluate declared stand module',
    );
  }

  const stands: ResolvedBatchLandStand[] = [];
  const refusals: BatchLandRefusal[] = [];
  for (const entry of discovered.entries) {
    const loaded = await loadDesktopDevStand({
      realCheckout: input.realCheckout,
      entry,
      bunExecutable,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (loaded.ok) stands.push(loaded.stand);
    else refusals.push(loaded.refusal);
  }

  if (refusals.length > 0) return { ok: false, refusals };
  return { ok: true, stands };
}
