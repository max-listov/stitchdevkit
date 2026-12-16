import path from 'node:path';
import type { LoadedReleaseContext } from './accountability/inspect.ts';
import { metadataOutput } from './accountability/support.ts';
import { CONSUMER_DEV_BACKUP_REL } from './consumer-dev-delivery-spec.ts';
import { classifyReleaseEngineLayout, inspectConsumerLayout } from './consumer-layout.ts';
import type { DoctorCheck } from './doctor-schema.ts';
import {
  RELEASE_RUNNER_PATH,
  type ReleaseProjectModuleResolution,
  resolveReleaseProjectModule,
} from './release-project-modules.ts';

/** The gate attestation is machine-local: Git does not track it. */
export async function attestationCheck(
  root: string,
  attestationPath: string,
): Promise<DoctorCheck> {
  const attestationRelative = path.relative(root, attestationPath).replaceAll('\\', '/');
  /*
   * `:(literal)` and `--` because this is a consumer-declared path, not a
   * pattern: a declaration beginning with `:` would otherwise read as pathspec
   * magic and silence the check while the file stays committed.
   */
  const pathspec = ['--', `:(literal)${attestationRelative}`];
  const inIndex = await metadataOutput(
    ['git', 'ls-files', '--error-unmatch', ...pathspec],
    root,
  );
  const cannotJudge = inIndex.exitCode === 128;
  const trackedInIndex = inIndex.exitCode === 0;
  /* HEAD as well as the index: a staged-only `git rm --cached` still ships the
   * file to every clone, and the next checkout restores it. */
  const inHead =
    cannotJudge || trackedInIndex
      ? null
      : await metadataOutput(
          ['git', 'ls-tree', '--name-only', 'HEAD', ...pathspec],
          root,
        );
  const trackedInHeadOnly =
    inHead !== null && inHead.exitCode === 0 && inHead.output.length > 0;
  return {
    id: 'attestation-untracked',
    status: cannotJudge || trackedInIndex || trackedInHeadOnly ? 'failed' : 'passed',
    blocking: true,
    detail: cannotJudge
      ? `cannot judge ${attestationRelative}: ${root} is not a Git work tree`
      : trackedInIndex
        ? `${attestationRelative} is tracked: run git rm --cached '${attestationRelative}' and ignore it`
        : trackedInHeadOnly
          ? `${attestationRelative} is already removed from the index but still in HEAD: commit the removal`
          : `${attestationRelative} is machine-local`,
  };
}

const CANONICAL_RELEASE_BOUNDARY_DIRS: ReadonlySet<string> = new Set([
  'scripts/release',
  'scripts/releases',
]);

/**
 * Pick the non-root install boundary that actually owns the repository's release engine, ignoring
 * unrelated nested standalone packages (starter templates, examples, fixtures) in repositories
 * that are not released by the DevKit engine or declare their release elsewhere.
 */
function resolveReleaseBoundaryInstallRoot(input: {
  readonly root: string;
  readonly installRoots: readonly string[];
  readonly resolvedModule: ReleaseProjectModuleResolution;
}): string | undefined {
  const candidates = input.installRoots.filter(
    (installRoot) => installRoot !== input.root,
  );
  if (candidates.length === 0) return undefined;
  const declaredDir =
    input.resolvedModule.status === 'found'
      ? path.posix.dirname(input.resolvedModule.module)
      : null;
  if (declaredDir !== null && declaredDir !== '.') {
    const exact = candidates.find(
      (installRoot) =>
        path.relative(input.root, installRoot).replaceAll('\\', '/') === declaredDir,
    );
    if (exact !== undefined) return exact;
    const ancestor = candidates.find((installRoot) => {
      const relative = path.relative(input.root, installRoot).replaceAll('\\', '/');
      return relative !== '' && declaredDir.startsWith(`${relative}/`);
    });
    if (ancestor !== undefined) return ancestor;
  }
  return candidates.find((installRoot) => {
    const relative = path.relative(input.root, installRoot).replaceAll('\\', '/');
    return CANONICAL_RELEASE_BOUNDARY_DIRS.has(relative);
  });
}

/**
 * The release boundary follows the canonical layout.
 *
 * The release boundary is a non-root install root that belongs to a real release boundary (the
 * directory owning a declared release module or canonical `scripts/release(s)`), never an
 * unrelated nested template or example package. A consumer that installs everything in one
 * boundary has a release layout only when its `release:check` says it releases from the
 * declaration alone (`devkit check`): its release is then the directory of the declaration,
 * which `devkit` runs from. Any other single-boundary consumer (including a library monorepo
 * not released by the DevKit engine) has no separate release layout to inspect and gets no
 * finding about one.
 */
export async function layoutChecks(input: {
  root: string;
  installRoots: readonly string[];
  rootScripts: Record<string, string>;
  loaded: LoadedReleaseContext;
  currentVersion: string | null;
}): Promise<DoctorCheck[]> {
  const { root, installRoots, rootScripts, loaded, currentVersion } = input;
  const checks: DoctorCheck[] = [];
  const resolvedModule = await resolveReleaseProjectModule(root);
  const declarationDirectory =
    resolvedModule.status === 'found'
      ? path.dirname(resolvedModule.module)
      : path.dirname(RELEASE_RUNNER_PATH);
  const releaseLayout = await classifyReleaseEngineLayout({
    consumerRoot: root,
    rootScripts,
  });
  const releaseCheckKind = releaseLayout.releaseCheck;
  const releaseRoot =
    resolveReleaseBoundaryInstallRoot({ root, installRoots, resolvedModule }) ??
    ((releaseCheckKind === 'declaration' ||
      releaseCheckKind === 'prepared-declaration') &&
    declarationDirectory !== '.'
      ? path.join(root, declarationDirectory)
      : undefined);
  if (releaseRoot) {
    const layoutFindings = await inspectConsumerLayout({
      consumerRoot: root,
      releaseRoot,
      rootScripts,
      version: currentVersion,
      updaterOwnedFiles: [
        ...loaded.dependencies.flatMap((entry) =>
          entry.packageFiles.map((file) => path.join(root, file)),
        ),
        ...installRoots.map((installRoot) => path.join(installRoot, 'bun.lock')),
        ...(loaded.release?.source === 'npm' && loaded.release.devDelivery !== undefined
          ? installRoots.map((installRoot) =>
              path.join(installRoot, CONSUMER_DEV_BACKUP_REL),
            )
          : []),
      ],
    });
    /*
     * Advisory while the fleet converges: these conventions make one
     * instruction fit every consumer, but a consumer that ignores them still
     * releases correctly. Raising them to blocking is a separate decision.
     */
    for (const finding of layoutFindings) {
      checks.push({
        id: finding.id,
        status: 'failed',
        blocking: finding.blocking ?? false,
        detail: finding.detail,
      });
    }
    if (layoutFindings.length === 0) {
      checks.push({
        id: 'layout',
        status: 'passed',
        blocking: false,
        detail: 'release boundary follows the canonical layout',
      });
    }
  } else if (releaseCheckKind === 'declaration' && declarationDirectory === '.') {
    if (releaseLayout.state === 'partial') {
      checks.push({
        id: 'layout-release-engine-partial',
        status: 'failed',
        blocking: true,
        detail: `partial DevKit release-engine layout; missing or incompatible: ${releaseLayout.missingPrerequisites.join(', ')}. Complete the canonical devkit.config.ts layout or remove leftover legacy files`,
      });
    } else {
      checks.push({
        id: 'layout',
        status: 'passed',
        blocking: false,
        detail: 'release declaration follows the canonical root devkit.config.ts layout',
      });
    }
  }
  return checks;
}
