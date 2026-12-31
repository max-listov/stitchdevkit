import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { readTasks } from './backlog-contract-corpus.ts';
import {
  EVIDENCE_DIR,
  EVIDENCE_MANIFEST,
  EVIDENCE_VERSION,
  evidenceDirOf,
} from './evidence/schema.ts';
import {
  type EvidenceFinding,
  inspectEvidenceFiles,
  inspectManifestFile,
  toPosixRelative,
} from './evidence-files.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
} from './repository-layout-schema.ts';

const PROOF_OF_WORK_DIRECTORY_NAME = 'proof-of-work';
interface EvidenceInspectionReport {
  root: string;
  documentationRoots: string[];
  checkedFolders: number;
  findings: EvidenceFinding[];
}

async function resolveEvidenceLayout(input: {
  root: string;
  documentationRoots?: readonly string[];
  backlogRoots?: readonly string[];
}): Promise<{
  documentationRoots: string[];
  resolvedBacklogRoots: string[];
  hasExplicitBacklogRoots: boolean;
}> {
  const passport = await readPassportForCatalog(input.root);
  const layout = passport === null ? null : declaredLayout(passport);
  const declaredDocs =
    input.documentationRoots ?? layout?.documentationRoots ?? DEFAULT_DOCUMENTATION_ROOTS;
  const hasExplicitBacklogRoots =
    input.backlogRoots !== undefined || layout?.backlogRoots !== undefined;
  const declaredBacklog =
    input.backlogRoots ?? layout?.backlogRoots ?? DEFAULT_BACKLOG_ROOTS;
  const emptyBacklogRoots: { roots: string[] } = { roots: [] };
  const [resolvedDocs, resolvedBacklog] = await Promise.all([
    resolveDocumentationRoots(input.root, declaredDocs),
    declaredBacklog.length === 0
      ? Promise.resolve(emptyBacklogRoots)
      : resolveBacklogRoots(input.root, declaredBacklog),
  ]);
  return {
    documentationRoots: resolvedDocs.roots,
    resolvedBacklogRoots: resolvedBacklog.roots.map((entry) =>
      path.posix.normalize(entry.split(path.sep).join('/')),
    ),
    hasExplicitBacklogRoots,
  };
}

interface BacklogTaskCache {
  resolvedBacklogRoots: readonly string[];
  hasExplicitBacklogRoots: boolean;
  byKey: Map<string, Map<string, string[]>>;
}

async function resolveTasksForDocRoot(input: {
  root: string;
  docRoot: string;
  cache: BacklogTaskCache;
}): Promise<Map<string, string[]>> {
  const siblingBacklog = path.posix.normalize(
    path.posix.join(input.docRoot.split(path.sep).join('/'), 'backlog'),
  );
  const siblingDeclared = input.cache.resolvedBacklogRoots.includes(siblingBacklog);
  let targetRoots: readonly string[];
  if (siblingDeclared) {
    targetRoots = [siblingBacklog];
  } else if (!input.cache.hasExplicitBacklogRoots) {
    const siblingStat = await lstatOrNull(path.join(input.root, siblingBacklog));
    targetRoots = siblingStat?.isDirectory()
      ? [siblingBacklog]
      : input.cache.resolvedBacklogRoots;
  } else {
    targetRoots = input.cache.resolvedBacklogRoots;
  }
  const cacheKey = targetRoots.join('\0');
  const existing = input.cache.byKey.get(cacheKey);
  if (existing !== undefined) return existing;
  const tasks = await readTasks(input.root, targetRoots);
  input.cache.byKey.set(cacheKey, tasks);
  return tasks;
}

async function inspectSingleEvidenceFolder(input: {
  root: string;
  docRoot: string;
  slug: string;
  folderAbsolute: string;
  cache: BacklogTaskCache;
}): Promise<EvidenceFinding[]> {
  const folderRelative = toPosixRelative(input.root, input.folderAbsolute);
  const findings: EvidenceFinding[] = [];
  const inspected = await inspectManifestFile(
    input.root,
    input.folderAbsolute,
    folderRelative,
  );
  findings.push(
    ...inspected.findings,
    ...(await inspectEvidenceFiles(input.root, input.folderAbsolute, inspected.manifest)),
  );
  const named = inspected.manifest?.task ?? '';
  const folderOfTask = evidenceDirOf(named);
  if (folderOfTask !== null && folderOfTask !== folderRelative) {
    findings.push({
      path: `${folderRelative}/${EVIDENCE_MANIFEST}`,
      reason: 'another-task',
      detail: `the manifest is of another task: ${named}`,
    });
  }
  const tasks = await resolveTasksForDocRoot({
    root: input.root,
    docRoot: input.docRoot,
    cache: input.cache,
  });
  if (!tasks.has(`${input.slug}.md`)) {
    findings.push({
      path: folderRelative,
      reason: 'missing-task',
      detail: `no matching backlog task ${input.slug}.md in any stage`,
    });
  }
  return findings;
}

async function inspectDocumentationRoot(input: {
  root: string;
  docRoot: string;
  onlySlug?: string;
  cache: BacklogTaskCache;
}): Promise<{ checkedFolders: number; findings: EvidenceFinding[] }> {
  const findings: EvidenceFinding[] = [];
  let checkedFolders = 0;

  if (input.onlySlug === undefined) {
    const proofOfWorkPath = path.join(
      input.root,
      input.docRoot,
      PROOF_OF_WORK_DIRECTORY_NAME,
    );
    const proofOfWorkStat = await lstatOrNull(proofOfWorkPath);
    if (
      proofOfWorkStat &&
      (proofOfWorkStat.isDirectory() || proofOfWorkStat.isSymbolicLink())
    ) {
      findings.push({
        path: toPosixRelative(input.root, proofOfWorkPath),
        reason: 'proof-of-work',
        detail: `legacy ${PROOF_OF_WORK_DIRECTORY_NAME}/ directory is forbidden; store task evidence under ${input.docRoot}/${EVIDENCE_DIR}/<task>/ with ${EVIDENCE_MANIFEST} version ${EVIDENCE_VERSION}`,
      });
    }
  }

  const evidenceDir = path.join(input.root, input.docRoot, EVIDENCE_DIR);
  const evidenceStat = await lstatOrNull(evidenceDir);
  if (evidenceStat === null) {
    return { checkedFolders, findings };
  }
  if (evidenceStat.isSymbolicLink()) {
    findings.push({
      path: toPosixRelative(input.root, evidenceDir),
      reason: 'symlink-in-evidence',
      detail: `${EVIDENCE_DIR} directory must not be a symlink`,
    });
    return { checkedFolders, findings };
  }
  if (!evidenceStat.isDirectory()) {
    findings.push({
      path: toPosixRelative(input.root, evidenceDir),
      reason: 'unreadable-evidence',
      detail: `${EVIDENCE_DIR} is not a directory`,
    });
    return { checkedFolders, findings };
  }

  if (input.onlySlug !== undefined) {
    const folderAbsolute = path.join(evidenceDir, input.onlySlug);
    const stat = await lstatOrNull(folderAbsolute);
    if (stat === null) return { checkedFolders, findings };
    if (stat.isSymbolicLink()) {
      findings.push({
        path: toPosixRelative(input.root, folderAbsolute),
        reason: 'symlink-in-evidence',
        detail: 'symlink inside evidence directory is not allowed',
      });
      return { checkedFolders, findings };
    }
    if (!stat.isDirectory()) return { checkedFolders, findings };
    checkedFolders += 1;
    findings.push(
      ...(await inspectSingleEvidenceFolder({
        root: input.root,
        docRoot: input.docRoot,
        slug: input.onlySlug,
        folderAbsolute,
        cache: input.cache,
      })),
    );
    return { checkedFolders, findings };
  }

  let entries: Dirent[];
  try {
    entries = await readdir(evidenceDir, { withFileTypes: true });
  } catch (error) {
    findings.push({
      path: toPosixRelative(input.root, evidenceDir),
      reason: 'unreadable-evidence',
      detail: `${EVIDENCE_DIR} directory could not be read (${error instanceof Error ? error.message : String(error)})`,
    });
    return { checkedFolders, findings };
  }

  const sorted = [...entries].sort((left, right) =>
    String(left.name).localeCompare(String(right.name)),
  );
  for (const entry of sorted) {
    const name = String(entry.name);
    const entryAbsolute = path.join(evidenceDir, name);
    if (entry.isSymbolicLink()) {
      findings.push({
        path: toPosixRelative(input.root, entryAbsolute),
        reason: 'symlink-in-evidence',
        detail: 'symlink inside evidence directory is not allowed',
      });
      continue;
    }
    if (!entry.isDirectory()) continue;
    checkedFolders += 1;
    findings.push(
      ...(await inspectSingleEvidenceFolder({
        root: input.root,
        docRoot: input.docRoot,
        slug: name,
        folderAbsolute: entryAbsolute,
        cache: input.cache,
      })),
    );
  }
  return { checkedFolders, findings };
}

/**
 * Verify that every `<docs>/evidence/<task>/` folder has a valid version 3 `evidence.json`
 * manifest (`EvidenceManifestSchema`), existing regular shot files matching declared byte
 * signatures and size ceilings, and a matching backlog task in any canonical stage, and that no
 * `<docs>/proof-of-work/` directory exists.
 */
export async function inspectEvidenceFolders(input: {
  root: string;
  documentationRoots?: readonly string[];
  backlogRoots?: readonly string[];
  onlySlug?: string;
}): Promise<EvidenceInspectionReport> {
  const root = path.resolve(input.root);
  const { documentationRoots, resolvedBacklogRoots, hasExplicitBacklogRoots } =
    await resolveEvidenceLayout({
      root,
      ...(input.documentationRoots
        ? { documentationRoots: input.documentationRoots }
        : {}),
      ...(input.backlogRoots ? { backlogRoots: input.backlogRoots } : {}),
    });
  const findings: EvidenceFinding[] = [];
  let checkedFolders = 0;
  const cache: BacklogTaskCache = {
    resolvedBacklogRoots,
    hasExplicitBacklogRoots,
    byKey: new Map(),
  };
  for (const docRoot of documentationRoots) {
    const result = await inspectDocumentationRoot({
      root,
      docRoot,
      ...(input.onlySlug === undefined ? {} : { onlySlug: input.onlySlug }),
      cache,
    });
    checkedFolders += result.checkedFolders;
    findings.push(...result.findings);
  }
  return { root, documentationRoots, checkedFolders, findings };
}
