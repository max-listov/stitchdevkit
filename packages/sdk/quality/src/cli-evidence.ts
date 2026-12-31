import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { type CliCommand, describeFailure, listOption, refuse } from './cli-context.ts';
import { inspectEvidenceFolders } from './evidence-contract.ts';
import {
  type EvidenceFinding,
  formatEvidenceFinding,
  inspectManifestFile,
  toPosixRelative,
} from './evidence-files.ts';
import {
  type EvidenceOfTask,
  evidenceOfTask,
  unprovenClaims,
} from './evidence-of-task.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const EVIDENCE_USAGE =
  'Usage: devkit quality evidence [paths...] [--documentation-roots <a,b>] [--backlog-roots <a,b>]\nA path is a repository, its documents, `evidence/`, one evidence folder, or a task: a task is also asked for what its evidence claims to prove.';

const ALLOWED_OPTIONS = new Set(['--help', '--documentation-roots', '--backlog-roots']);

async function findRepositoryRootUpwards(startDirectory: string): Promise<string | null> {
  let current = path.resolve(startDirectory);
  for (;;) {
    const [passport, git] = await Promise.all([
      lstatOrNull(path.join(current, PASSPORT_FILE)),
      lstatOrNull(path.join(current, '.git')),
    ]);
    if (passport !== null || git !== null) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

interface EvidenceTarget {
  root: string;
  documentationRoots?: string[];
  backlogRoots?: string[];
  onlySlug?: string;
}

async function resolveEvidenceTarget(
  targetPath: string,
  explicitDocs: string[] | undefined,
  explicitBacklog: string[] | undefined,
): Promise<EvidenceTarget> {
  const absolute = path.resolve(targetPath);
  const baseName = path.basename(absolute);
  const parentDir = path.dirname(absolute);
  const parentName = path.basename(parentDir);

  if (baseName === 'proof-of-work' || baseName === 'evidence') {
    const repoRoot =
      (await findRepositoryRootUpwards(parentDir)) ?? path.dirname(parentDir);
    const relativeDoc = path.relative(repoRoot, parentDir).split(path.sep).join('/');
    return {
      root: repoRoot,
      documentationRoots: [relativeDoc === '' ? '.' : relativeDoc],
      ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
    };
  }
  if (parentName === 'evidence') {
    const docDir = path.dirname(parentDir);
    const repoRoot = (await findRepositoryRootUpwards(docDir)) ?? path.dirname(docDir);
    const relativeDoc = path.relative(repoRoot, docDir).split(path.sep).join('/');
    return {
      root: repoRoot,
      documentationRoots: [relativeDoc === '' ? '.' : relativeDoc],
      ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
      onlySlug: baseName,
    };
  }
  if (explicitDocs === undefined && (await isDocumentationRoot(absolute))) {
    const repoRoot = (await findRepositoryRootUpwards(absolute)) ?? parentDir;
    return {
      root: repoRoot,
      documentationRoots: [toPosixRelative(repoRoot, absolute)],
      ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
    };
  }
  return {
    root: absolute,
    ...(explicitDocs ? { documentationRoots: explicitDocs } : {}),
    ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
  };
}

/** A folder that holds tasks or their evidence and is no repository: `docs` named by itself. */
async function isDocumentationRoot(folder: string): Promise<boolean> {
  const [passport, git, backlog, evidence] = await Promise.all(
    [PASSPORT_FILE, '.git', 'backlog', 'evidence'].map((name) =>
      lstatOrNull(path.join(folder, name)),
    ),
  );
  return (
    passport === null &&
    git === null &&
    Boolean(backlog?.isDirectory() || evidence?.isDirectory())
  );
}

/** What only the check of one task asks: that it has evidence, and that its acceptance has what the evidence claims. */
async function inspectClaims(of: EvidenceOfTask): Promise<EvidenceFinding[]> {
  const folder = toPosixRelative(of.root, of.folder);
  if ((await lstatOrNull(of.folder)) === null)
    return [
      { path: folder, reason: 'missing-manifest', detail: `${of.task} has no evidence` },
    ];
  const { manifest } = await inspectManifestFile(of.root, of.folder, folder);
  return manifest === null ? [] : await unprovenClaims(of, manifest);
}

/**
 * Verify that every `<docs>/evidence/<task>/` directory carries an `evidence.json` manifest with
 * numeric `version: 3` and a matching backlog task, and that no `<docs>/proof-of-work/` directory
 * exists. A path of a task is its evidence folder.
 */
export async function checkEvidence(input: {
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly documentationRoots?: string[] | undefined;
  readonly backlogRoots?: string[] | undefined;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}): Promise<number> {
  const stop = (reason: string): number => {
    input.err(reason);
    return 2;
  };
  const rawTargets = input.paths.length > 0 ? input.paths : ['.'];

  const allFindings: EvidenceFinding[] = [];
  let totalChecked = 0;

  for (const rawTarget of rawTargets) {
    const resolved = path.resolve(input.cwd, rawTarget);
    const stat = await lstatOrNull(resolved);
    if (stat === null) {
      return stop(`evidence path does not exist: ${rawTarget}`);
    }
    const task = stat.isFile() ? await evidenceOfTask(resolved) : null;
    if (stat.isFile() && task === null)
      return stop(
        `evidence is asked of a task in <docs>/backlog/<stage>/, not of ${rawTarget}`,
      );
    let target: EvidenceTarget;
    let report: Awaited<ReturnType<typeof inspectEvidenceFolders>>;
    try {
      target = await resolveEvidenceTarget(
        task?.folder ?? resolved,
        input.documentationRoots,
        input.backlogRoots,
      );
      report = await inspectEvidenceFolders(target);
      if (task !== null) report.findings.push(...(await inspectClaims(task)));
    } catch (error) {
      return stop(describeFailure(error));
    }
    totalChecked += report.checkedFolders;
    const prefix =
      rawTargets.length > 1 && path.resolve(target.root) !== path.resolve(input.cwd)
        ? `${rawTarget}:`
        : '';
    for (const finding of report.findings) {
      allFindings.push({
        ...finding,
        path: prefix ? `${prefix}${finding.path}` : finding.path,
      });
    }
  }

  if (allFindings.length > 0) {
    for (const finding of allFindings) {
      input.err(formatEvidenceFinding(finding));
    }
    input.err(
      `❌ evidence: ${allFindings.length} finding(s) across ${totalChecked} folder(s)`,
    );
    return 1;
  }
  input.out(
    totalChecked === 0
      ? '✅ evidence: no evidence folders found'
      : `✅ evidence: ${totalChecked} folder(s) verified`,
  );
  return 0;
}

/** `evidence [paths...]` of `devkit quality`. */
export const runEvidence: CliCommand = async (context) => {
  if (context.options.has('--help') || context.paths.includes('--help')) {
    context.out(EVIDENCE_USAGE);
    return 0;
  }
  for (const option of context.options.keys()) {
    if (!ALLOWED_OPTIONS.has(option)) {
      return refuse(context, `evidence does not accept ${option}`, 2);
    }
  }
  return await checkEvidence({
    paths: context.paths,
    cwd: context.cwd,
    documentationRoots: listOption(context, '--documentation-roots'),
    backlogRoots: listOption(context, '--backlog-roots'),
    out: context.out,
    err: context.err,
  });
};
