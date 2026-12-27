import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFile } from '../../src/bounded-file.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import { readTasks } from './backlog-contract-corpus.ts';
import {
  EVIDENCE_DIR,
  EVIDENCE_MANIFEST,
  EVIDENCE_VERSION,
  type EvidenceManifest,
  EvidenceManifestSchema,
  evidenceManifestProblems,
  evidenceMediaOf,
} from './evidence/schema.ts';
import { mediaBytesMatch } from './media-signature.ts';
import { readPassport } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
} from './repository-layout-schema.ts';

const EVIDENCE_MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
const PROOF_OF_WORK_DIRECTORY_NAME = 'proof-of-work';
const BINARY_SNIFF_BYTES = 64;
const TEXT_SNIFF_BYTES = 8192;

type EvidenceFindingReason =
  | 'missing-manifest'
  | 'invalid-manifest-version'
  | 'invalid-manifest'
  | 'unreadable-manifest'
  | 'missing-shot-file'
  | 'shot-file-too-large'
  | 'shot-file-type-mismatch'
  | 'missing-task'
  | 'proof-of-work'
  | 'symlink-in-evidence'
  | 'unreadable-evidence';

export interface EvidenceFinding {
  path: string;
  reason: EvidenceFindingReason;
  detail: string;
}

interface EvidenceInspectionReport {
  root: string;
  documentationRoots: string[];
  checkedFolders: number;
  findings: EvidenceFinding[];
}

function toPosixRelative(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  return (relative === '' ? '.' : relative).split(path.sep).join('/');
}

function formatByteCeiling(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  const kib = bytes / 1024;
  return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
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
  const passport = await readPassport(input.root);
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

async function readLeadingBytes(filePath: string, limit: number): Promise<Uint8Array> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = new Uint8Array(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function inspectManifestShots(
  root: string,
  folderAbsolute: string,
  manifest: EvidenceManifest,
): Promise<EvidenceFinding[]> {
  const uniqueFiles = new Set<string>();
  for (const round of manifest.rounds) {
    for (const item of round.items) {
      for (const shot of item.shots) {
        uniqueFiles.add(shot.file);
      }
    }
  }

  const findings: EvidenceFinding[] = [];
  for (const fileName of [...uniqueFiles].sort((left, right) =>
    left.localeCompare(right),
  )) {
    const shotAbsolute = path.join(folderAbsolute, fileName);
    const shotRelative = toPosixRelative(root, shotAbsolute);
    const stat = await lstatOrNull(shotAbsolute);
    if (stat === null) {
      findings.push({
        path: shotRelative,
        reason: 'missing-shot-file',
        detail: `referenced shot file does not exist: ${fileName}`,
      });
      continue;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (!stat.isFile()) {
      findings.push({
        path: shotRelative,
        reason: 'missing-shot-file',
        detail: `referenced shot is not a regular file: ${fileName}`,
      });
      continue;
    }
    const media = evidenceMediaOf(fileName);
    if (media === null) continue;
    if (stat.size > media.max) {
      findings.push({
        path: shotRelative,
        reason: 'shot-file-too-large',
        detail: `${fileName} exceeds the ${formatByteCeiling(media.max)} limit (${formatByteCeiling(stat.size)})`,
      });
      continue;
    }
    const ext = fileName.split('.').at(-1)?.toLowerCase() ?? '';
    const sniffBytes = media.media === 'text' ? TEXT_SNIFF_BYTES : BINARY_SNIFF_BYTES;
    let head: Uint8Array;
    try {
      head = await readLeadingBytes(shotAbsolute, sniffBytes);
    } catch (error) {
      findings.push({
        path: shotRelative,
        reason: 'unreadable-evidence',
        detail: `${fileName} could not be read (${error instanceof Error ? error.message : String(error)})`,
      });
      continue;
    }
    if (!mediaBytesMatch(ext, head)) {
      findings.push({
        path: shotRelative,
        reason: 'shot-file-type-mismatch',
        detail: `${fileName} contents do not match its .${ext} extension`,
      });
    }
  }
  return findings;
}

async function inspectManifestFile(
  root: string,
  folderAbsolute: string,
  folderRelative: string,
): Promise<{ manifest: EvidenceManifest | null; findings: EvidenceFinding[] }> {
  const manifestPath = path.join(folderAbsolute, EVIDENCE_MANIFEST);
  const manifestRelative = toPosixRelative(root, manifestPath);
  const stat = await lstatOrNull(manifestPath);
  if (stat === null) {
    return {
      manifest: null,
      findings: [
        {
          path: folderRelative,
          reason: 'missing-manifest',
          detail: `missing ${EVIDENCE_MANIFEST}`,
        },
      ],
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      manifest: null,
      findings: [
        {
          path: manifestRelative,
          reason: 'unreadable-manifest',
          detail: `${EVIDENCE_MANIFEST} must be a regular file (not a symlink or directory)`,
        },
      ],
    };
  }
  let rawText: string;
  try {
    rawText = await readBoundedRegularFile(manifestPath, EVIDENCE_MANIFEST_MAX_BYTES);
  } catch (error) {
    return {
      manifest: null,
      findings: [
        {
          path: manifestRelative,
          reason: 'unreadable-manifest',
          detail: `${EVIDENCE_MANIFEST} could not be read (${error instanceof Error ? error.message : String(error)})`,
        },
      ],
    };
  }
  const parsedJson = parseJsonOrNull(rawText);
  if (
    parsedJson === null ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    return {
      manifest: null,
      findings: [
        {
          path: manifestRelative,
          reason: 'invalid-manifest-version',
          detail: `${EVIDENCE_MANIFEST} is not a valid JSON object with version ${EVIDENCE_VERSION}`,
        },
      ],
    };
  }
  if (Reflect.get(parsedJson, 'version') !== EVIDENCE_VERSION) {
    return {
      manifest: null,
      findings: [
        {
          path: manifestRelative,
          reason: 'invalid-manifest-version',
          detail: `${EVIDENCE_MANIFEST} must declare numeric "version": ${EVIDENCE_VERSION}`,
        },
      ],
    };
  }
  const parsed = EvidenceManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const problems = evidenceManifestProblems(parsedJson);
    return {
      manifest: null,
      findings: problems.map((detail) => ({
        path: manifestRelative,
        reason: 'invalid-manifest',
        detail,
      })),
    };
  }
  return { manifest: parsed.data, findings: [] };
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

async function inspectEvidenceFolderSymlinks(
  root: string,
  folderAbsolute: string,
  skipManifestPath: string,
): Promise<EvidenceFinding[]> {
  const findings: EvidenceFinding[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      findings.push({
        path: toPosixRelative(root, directory),
        reason: 'unreadable-evidence',
        detail: `${EVIDENCE_DIR} directory could not be read (${error instanceof Error ? error.message : String(error)})`,
      });
      return;
    }
    const sorted = [...entries].sort((left, right) =>
      String(left.name).localeCompare(String(right.name)),
    );
    for (const entry of sorted) {
      const entryAbsolute = path.join(directory, String(entry.name));
      if (entry.isSymbolicLink()) {
        if (entryAbsolute === skipManifestPath) continue;
        findings.push({
          path: toPosixRelative(root, entryAbsolute),
          reason: 'symlink-in-evidence',
          detail: 'symlink inside evidence directory is not allowed',
        });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(entryAbsolute);
      }
    }
  };
  await walk(folderAbsolute);
  return findings;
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
  findings.push(...inspected.findings);
  if (inspected.manifest !== null) {
    findings.push(
      ...(await inspectManifestShots(
        input.root,
        input.folderAbsolute,
        inspected.manifest,
      )),
    );
  }
  findings.push(
    ...(await inspectEvidenceFolderSymlinks(
      input.root,
      input.folderAbsolute,
      path.join(input.folderAbsolute, EVIDENCE_MANIFEST),
    )),
  );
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

/** Format one finding as `<path> — <detail>`. */
export function formatEvidenceFinding(finding: EvidenceFinding): string {
  return `${finding.path} — ${finding.detail}`;
}
