import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import { compareCodeUnits } from '../artifact/artifact-path.ts';
import { walkOutputTree } from '../artifact/output-tree-walk.ts';
import { assertPortableArtifactFileBudget } from '../artifact/portable-artifact-limits.ts';
import { unboundedBuildClasses } from './build-bounds.ts';
import {
  type BuildBound,
  DEFAULT_HERMETIC_BUILD_BOUNDS,
} from './build-bounds-contract.ts';
import {
  assertDeclaredBuildData,
  type BuildDataDeclaration,
  type BuildDataRefusal,
  type BuildDataSnapshot,
} from './build-data.ts';
import { BUILD_IN_PLACE_BOUNDARY, type BuildMode } from './build-mode.ts';

/*
 * The engine builds on the target machine, in its environment, and that is the
 * defect this file closes: the build runs *twice*.
 *
 * Built and proven on one machine, shipped, then built again on production and
 * checked again — so what serves production is a second, unproven build, and
 * the evidence belongs to bytes that are not there. The intended flow is build
 * and prove once → transfer the bytes → check that they start → activate.
 *
 * Hermeticity is the technique, not the claim. It is not achieved by asking a
 * project to behave: it is achieved by not handing the build anything it did
 * not declare, and then refusing an artifact that carries a value of place back
 * out. What that buys is named by the verdict below — no undeclared input —
 * which is narrower than "portable" and is the part we can actually check.
 *
 * The mode itself lives in `build-mode.ts`, a leaf both contract schemas can
 * read while they are still being evaluated.
 */

/*
 * What the receiving node checks, written down so it cannot grow back into a build. Each line is a
 * fact about the bytes that arrived, not about the source they came from:
 *  - every file named by the manifest is present and hashes to its recorded digest;
 *  - the artifact identity matches this node platform and runtime version;
 *  - the declared entry point exists and is executable;
 *  - the process starts and reaches its declared readiness probe;
 *  - nothing is installed, compiled, bundled or fetched.
 */

/**
 * What no verdict covers, named where the verdict is given.
 *
 * These are not in the bound vocabulary (`build-bounds.ts`) on purpose: a
 * project cannot declare a bound this program would not keep, so it cannot come
 * to rely on one. What a project *can* declare is imposed by denying the input,
 * and what it cannot is written here as a fact the reader meets rather than a
 * promise. Returning a word as strong as `hermetic` while listing nothing would
 * be claiming a guarantee we do not give.
 */
const BUILD_UNBOUNDED: readonly string[] = [
  'clock and timezone',
  'toolchain versions beyond the declared runtime',
  'files outside the candidate that the build may read',
  'values shorter than the distinctive length, which are not scanned for',
];

type BuildInputRefusal =
  | 'opaque-environment-file'
  | 'place-value-in-artifact'
  | 'undeclared-environment-name'
  | BuildDataRefusal;

/**
 * What this verdict claims, narrowed to what it checks.
 *
 * The status used to read `bounded-environment`, and everything around it was
 * written as though the answer were "these bytes are portable". It never was.
 * The check is that every input the build received was declared — environment
 * names, bounds, and now data — and that the artifact does not carry a value of
 * place back out. Portability is a property a project either has and proves or
 * honestly does not have; this says the narrower thing it can actually stand
 * behind, and lists what remains unbounded next to it.
 */
type BuildInputVerdict =
  | {
      mode: 'build-in-place';
      status: 'bound-to-this-node';
      boundary: readonly string[];
    }
  | {
      mode: 'portable-artifact';
      status: 'no-undeclared-input';
      /** What this project asked for and this node actually imposed. */
      bounds: readonly BuildBound[];
      /** The data this build was given, pinned by digest. */
      data: readonly BuildDataSnapshot[];
      unbounded: readonly string[];
    }
  | {
      mode: 'portable-artifact';
      status: 'refused';
      reason: BuildInputRefusal;
      input: string;
      detail: string;
    };

/**
 * The build sees declared names and nothing else.
 *
 * This is the fail-closed half. An undeclared value cannot leak into an
 * artifact that was never given it, so the gate below only has to catch the
 * values we *did* hand over — the ones that arrive by declared name and belong
 * to the place rather than to the code.
 */
export function hermeticBuildEnvironment(input: {
  declared: readonly string[];
  values: Readonly<Record<string, string>>;
  ambient?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  /*
   * Three sources, and the order matters. Supplied values are what the engine
   * and the node hand over — they are declared by definition, and dropping them
   * would take the release binding away from the build along with the ambient
   * noise. Declared names are filled from the machine when nobody supplied them.
   * Base names are the ones a toolchain needs to run at all.
   */
  const environment: Record<string, string> = { ...input.values };
  for (const name of [...HERMETIC_BUILD_BASE_NAMES, ...input.declared]) {
    if (environment[name] !== undefined) continue;
    const value = input.ambient?.[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

/**
 * Names a build gets whether or not it declared them.
 *
 * They are listed rather than assumed, because a list can be argued with. A
 * toolchain that cannot find a home directory or a temporary directory does not
 * fail hermetically — it just fails, and pretending otherwise would make the
 * restriction a thing projects work around instead of a thing they use.
 */
export const HERMETIC_BUILD_BASE_NAMES: readonly string[] = ['HOME', 'PATH', 'TMPDIR'];

/** Names a hermetic build asked for and nobody supplied. */
export function undeclaredEnvironmentNames(input: {
  declared: readonly string[];
  values: Readonly<Record<string, string>>;
}): string[] {
  return input.declared.filter((name) => input.values[name] === undefined).sort();
}

/*
 * Short values match by accident. A port number is three or five digits and
 * appears in any bundle that does arithmetic, so scanning for it proves nothing
 * and would refuse honest artifacts. The gate looks for values distinctive
 * enough that finding one is evidence rather than coincidence.
 */
const MINIMUM_DISTINCTIVE_LENGTH = 8;

/** Values of place that must not survive into transferable bytes. */
export function distinctivePlaceValues(
  binding: Readonly<Record<string, string>>,
): Array<{ name: string; value: string }> {
  return Object.entries(binding)
    .filter(([, value]) => value.length >= MINIMUM_DISTINCTIVE_LENGTH)
    .map(([name, value]) => ({ name, value }))
    .sort((left, right) => compareCodeUnits(left.name, right.name));
}

export async function collectFiles(
  root: string,
  within = '',
  options?: { maxFiles?: number | undefined; outputs?: readonly string[] | undefined },
): Promise<string[]> {
  const resolvedRoot = (await lstat(root)).isSymbolicLink() ? await realpath(root) : root;
  const maxFiles = options?.maxFiles;
  const files: string[] = [];
  const { truncated } = await walkOutputTree({
    root: resolvedRoot,
    startPaths: [within],
    maxEntries: maxFiles,
    includeSymlinks: false,
    onEntry: (entry) => {
      if (entry.kind === 'file') {
        files.push(entry.path);
      }
    },
  });
  if (maxFiles !== undefined) {
    assertPortableArtifactFileBudget(files, {
      maxFiles,
      outputs: options?.outputs,
      truncated,
    });
  }
  return files.sort();
}

/**
 * Refuse an artifact that carries the place it was built in.
 *
 * "Let every project watch out for itself" was rejected as an answer: the whole
 * point of transferable bytes is that nobody has to remember. A refusal names
 * the input that leaked, because "this is not hermetic" is not actionable and
 * "STATE_ROOT appears in dist/server.js" is.
 */
export async function assertDeclaredBuildInputs(input: {
  mode: BuildMode;
  artifactRoot: string;
  binding: Readonly<Record<string, string>>;
  environmentFile?: string | null;
  declaredNames?: readonly string[];
  /** The data this repository declares its build reads. */
  declaredData?: readonly BuildDataDeclaration[];
  /** The pinned snapshots this node actually handed the build. */
  suppliedData?: readonly BuildDataSnapshot[];
  /**
   * The declared build outputs, relative to the artifact root. Given none, the
   * whole tree is scanned; given some, only those — the engine writes metadata
   * of its own next to them and that metadata is supposed to name the place.
   */
  outputs?: readonly string[];
  /** The bounds this node imposed on the build; absent reads as the hermetic default. */
  bounds?: readonly BuildBound[];
}): Promise<BuildInputVerdict> {
  if (input.mode === 'build-in-place') {
    return {
      mode: 'build-in-place',
      status: 'bound-to-this-node',
      boundary: BUILD_IN_PLACE_BOUNDARY,
    };
  }
  /*
   * Data first, and in both directions: a snapshot this node handed over that
   * the repository never asked for is an undeclared input exactly like an
   * ambient environment variable, and it reaches the artifact the same way.
   */
  const data = assertDeclaredBuildData({
    declared: input.declaredData ?? [],
    supplied: input.suppliedData ?? [],
  });
  if (data.status === 'refused') {
    return {
      mode: 'portable-artifact',
      status: 'refused',
      reason: data.reason,
      input: data.input,
      detail: data.detail,
    };
  }
  if (input.environmentFile) {
    const environmentFile = input.environmentFile;
    const present = (await orNullWhenAbsent(() => stat(environmentFile))) !== null;
    if (present) {
      return {
        mode: 'portable-artifact',
        status: 'refused',
        reason: 'opaque-environment-file',
        input: input.environmentFile,
        detail:
          'A hermetic build reads declared names, never an opaque environment file linked into the candidate.',
      };
    }
  }
  const missing = undeclaredEnvironmentNames({
    declared: input.declaredNames ?? [],
    values: input.binding,
  });
  const firstMissing = missing[0];
  if (firstMissing !== undefined) {
    return {
      mode: 'portable-artifact',
      status: 'refused',
      reason: 'undeclared-environment-name',
      input: firstMissing,
      detail: `The repository declares ${firstMissing} and this node supplies no value for it.`,
    };
  }
  const place = distinctivePlaceValues(input.binding);
  if (place.length > 0) {
    const scanned = input.outputs
      ? (
          await Promise.all(
            input.outputs.map(async (output) => {
              const target = path.join(input.artifactRoot, output);
              const metadata = await orNullWhenAbsent(() => stat(target));
              if (!metadata) return [];
              if (metadata.isDirectory()) {
                return (await collectFiles(target)).map((file) =>
                  path.join(output, file),
                );
              }
              return [output];
            }),
          )
        ).flat()
      : await collectFiles(input.artifactRoot);
    for (const file of scanned) {
      const contents = await readTextOrNull(path.join(input.artifactRoot, file));
      if (contents === null) continue;
      const leak = place.find((candidate) => contents.includes(candidate.value));
      if (leak) {
        return {
          mode: 'portable-artifact',
          status: 'refused',
          reason: 'place-value-in-artifact',
          input: leak.name,
          detail: `The value of ${leak.name} appears in ${file}, so these bytes belong to this node and cannot be transferred.`,
        };
      }
    }
  }
  const bounds = input.bounds ?? DEFAULT_HERMETIC_BUILD_BOUNDS;
  return {
    mode: 'portable-artifact',
    status: 'no-undeclared-input',
    bounds,
    data: data.snapshots,
    unbounded: [...unboundedBuildClasses(bounds), ...BUILD_UNBOUNDED],
  };
}

type DeclaredEnvironmentReadVerdict =
  | { status: 'read'; names: readonly string[] }
  | {
      status: 'refused';
      reason: 'declared-environment-name-unread';
      name: string;
      detail: string;
    };

/**
 * The node injected the value and stopped there.
 *
 * A repository declares the name its role reads, and the node fills it — but
 * nothing ever checked that the role reads it. A role that takes its port from
 * a supervision file argument instead comes up **on the wrong port, silently**,
 * and from the node's side everything succeeded: the variable was supplied, the
 * process started, the probe passed against whatever was actually listening.
 *
 * So the declared name is looked for in the bytes that will run. Finding it is
 * not proof the role uses it well; not finding it is proof the role cannot use
 * it at all, and that is the case worth refusing before anything starts.
 */
export async function assertDeclaredEnvironmentIsRead(input: {
  /** Each output where its serving bytes are: built here, or reused from the release it is bound to. */
  outputs: readonly { root: string; output: string }[];
  names: readonly string[];
}): Promise<DeclaredEnvironmentReadVerdict> {
  const names = [...new Set(input.names)].sort();
  if (names.length === 0) return { status: 'read', names };
  const scanned = (
    await Promise.all(
      input.outputs.map(async ({ root, output }) => {
        const target = path.join(root, output);
        const metadata = await orNullWhenAbsent(() => stat(target));
        if (!metadata) return [];
        if (metadata.isDirectory()) {
          return (await collectFiles(target)).map((file) => path.join(target, file));
        }
        return [target];
      }),
    )
  ).flat();
  const contents = await Promise.all(scanned.map((file) => readTextOrNull(file)));
  for (const name of names) {
    if (!contents.some((text) => text?.includes(name))) {
      return {
        status: 'refused',
        reason: 'declared-environment-name-unread',
        name,
        detail: `The repository declares ${name} and no declared output contains it, so the role cannot be reading the value this node supplies.`,
      };
    }
  }
  return { status: 'read', names };
}

/** What an operator reads when the gate refuses. */
export function describeBuildInputVerdict(verdict: BuildInputVerdict): string {
  if (verdict.status === 'bound-to-this-node') {
    return `build-in-place: ${verdict.boundary.join('; ')}`;
  }
  if (verdict.status === 'no-undeclared-input') {
    const data =
      verdict.data.length > 0
        ? `; data ${verdict.data.map((snapshot) => `${snapshot.id}@${snapshot.digest.slice(0, 12)}`).join(', ')}`
        : '';
    return `no-undeclared-input: imposed ${verdict.bounds.length > 0 ? verdict.bounds.join(', ') : 'nothing'}, and the artifact carries no value of place${data}; still unbounded — ${verdict.unbounded.join(', ')}`;
  }
  return `${verdict.reason}: ${verdict.detail}`;
}
