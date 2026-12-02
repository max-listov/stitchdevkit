import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import {
  type CliCommand,
  describeFailure,
  listOption,
  refuse,
  resolvePath,
} from './cli-context.ts';
import {
  type EvidenceFinding,
  formatEvidenceFinding,
  inspectEvidenceFolders,
} from './evidence-contract.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const EVIDENCE_USAGE =
  'Usage: devkit-quality evidence [paths...] [--documentation-roots <a,b>] [--backlog-roots <a,b>]';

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

  if (baseName === 'proof-of-work') {
    const docDir = parentDir;
    const repoRoot = (await findRepositoryRootUpwards(docDir)) ?? path.dirname(docDir);
    const relativeDoc = path.relative(repoRoot, docDir).split(path.sep).join('/');
    return {
      root: repoRoot,
      documentationRoots: [relativeDoc === '' ? '.' : relativeDoc],
      ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
    };
  }
  if (baseName === 'evidence') {
    const docDir = parentDir;
    const repoRoot = (await findRepositoryRootUpwards(docDir)) ?? path.dirname(docDir);
    const relativeDoc = path.relative(repoRoot, docDir).split(path.sep).join('/');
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
  return {
    root: absolute,
    ...(explicitDocs ? { documentationRoots: explicitDocs } : {}),
    ...(explicitBacklog ? { backlogRoots: explicitBacklog } : {}),
  };
}

/**
 * `evidence [paths...]`: verify that every `<docs>/evidence/<task>/` directory carries an
 * `evidence.json` manifest with numeric `version: 3` and a matching backlog task, and that no
 * `<docs>/proof-of-work/` directory exists.
 */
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
  const explicitDocs = listOption(context, '--documentation-roots');
  const explicitBacklog = listOption(context, '--backlog-roots');
  const rawTargets = context.paths.length > 0 ? context.paths : ['.'];

  const allFindings: EvidenceFinding[] = [];
  let totalChecked = 0;

  for (const rawTarget of rawTargets) {
    const resolved = resolvePath(context, rawTarget);
    const stat = await lstatOrNull(resolved);
    if (stat === null) {
      return refuse(context, `evidence path does not exist: ${rawTarget}`, 2);
    }
    const target = await resolveEvidenceTarget(resolved, explicitDocs, explicitBacklog);
    let report: Awaited<ReturnType<typeof inspectEvidenceFolders>>;
    try {
      report = await inspectEvidenceFolders(target);
    } catch (error) {
      return refuse(context, describeFailure(error), 2);
    }
    totalChecked += report.checkedFolders;
    const prefix =
      rawTargets.length > 1 && path.resolve(target.root) !== path.resolve(context.cwd)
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
      context.err(formatEvidenceFinding(finding));
    }
    context.err(
      `❌ evidence: ${allFindings.length} finding(s) across ${totalChecked} folder(s)`,
    );
    return 1;
  }
  context.out(
    totalChecked === 0
      ? '✅ evidence: no evidence folders found'
      : `✅ evidence: ${totalChecked} folder(s) verified`,
  );
  return 0;
};
