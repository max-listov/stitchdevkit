import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFile } from '../../src/bounded-file.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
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

const EVIDENCE_MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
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
  | 'another-task'
  | 'unproven-claim'
  | 'proof-of-work'
  | 'symlink-in-evidence'
  | 'unreadable-evidence';

export interface EvidenceFinding {
  path: string;
  reason: EvidenceFindingReason;
  detail: string;
}

/** A path from the root of its repository, with `/` on every system. */
export function toPosixRelative(root: string, absolutePath: string): string {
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

/** The manifest of one evidence folder, or why it is not one. */
export async function inspectManifestFile(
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

/**
 * What is wrong with the files of one evidence folder: a shot the manifest names and nobody can open, one over its limit
 * or of another type than its name says, and a symlink anywhere in it.
 */
export async function inspectEvidenceFiles(
  root: string,
  folderAbsolute: string,
  manifest: EvidenceManifest | null,
): Promise<EvidenceFinding[]> {
  return [
    ...(manifest === null
      ? []
      : await inspectManifestShots(root, folderAbsolute, manifest)),
    ...(await inspectEvidenceFolderSymlinks(
      root,
      folderAbsolute,
      path.join(folderAbsolute, EVIDENCE_MANIFEST),
    )),
  ];
}

/** Format one finding as `<path> — <detail>`. */
export function formatEvidenceFinding(finding: EvidenceFinding): string {
  return `${finding.path} — ${finding.detail}`;
}
