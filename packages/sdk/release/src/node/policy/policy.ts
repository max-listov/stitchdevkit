import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { DEV_STAND_HOST_DEFAULTS_FILE } from '../../dev-stand/host-defaults-contract.ts';
import { readBoundedRegularFileNoFollow } from '../../dev-stand/ownership.ts';
import { OUTSIDE_QUEUE_POLICY_FILE } from '../../run/outside-queue.ts';
import { DEV_STAND_PARKING_FILE } from '../dev-stands/parking-policy.ts';
import { NODE_RUN_QUEUE_POLICY_FILE } from '../run-queue-policy.ts';
import {
  DEPLOYMENT_BINDINGS_DIRECTORY,
  DeploymentBindingSchema,
  deploymentBindingRelativePath,
} from './deployment-binding-contract.ts';
import {
  judgeDeploymentBindingText,
  judgeNodePolicyText,
  POLICY_FILES,
  type PolicyFile,
  SCHEMA_TO_POLICY_FILE,
} from './judge.ts';
import { type PolicyVerdict, parsedJson } from './parse-document.ts';
import type { ReleaseMemorySystemdProbe } from './release-memory-contract.ts';

/** Subdirectory under the node's state root where prior policy revisions are kept locally. */
export const NODE_POLICY_HISTORY_DIRECTORY = 'node-policy-history';

const MAX_HISTORY_SNAPSHOTS_PER_FILE = 50;

const PolicySchemaTagSchema = z.object({ schema: z.string() });

/** How `check` or `write` locates the candidate policy file(s) on this machine. */
type NodePolicySource =
  | { kind: 'in-place' }
  | { kind: 'directory'; directory: string }
  | { kind: 'file'; file: string };

export interface NodePolicyRequest {
  mode: 'check' | 'write';
  source: NodePolicySource;
  to: string;
  /** Where the queue's own files are, when the active queue policy is not in `to`. */
  queueDir?: string | null;
  layout: string;
  historyDir: string | null;
}

export interface NodePolicyShowRequest {
  configDir: string;
  /** Where the queue's own files are, when the active queue policy is not in `configDir`. */
  queueDir?: string | null;
  layout: string;
  historyDir: string | null;
}

export interface NodePolicyDependencies {
  systemd?: ReleaseMemorySystemdProbe;
  now?: () => Date;
}

/** A policy file, or a deployment binding by its path under the policy directory. */
type PolicyEntryName = string;

interface JudgedFile {
  name: PolicyEntryName;
  sourcePath: string;
  verdict: 'sound' | 'refused';
  said: string;
  text: string;
}

interface NodePolicyShowEntry {
  name: PolicyEntryName;
  path: string;
  present: boolean;
  verdict: 'absent' | 'sound' | 'refused';
  said: string;
  document: unknown;
}

interface NodePolicyShowResult {
  schema: 'node-policy-show/v1';
  configDir: string;
  layoutFile: string;
  historyDir: string | null;
  files: NodePolicyShowEntry[];
}

function isPolicyFileName(name: string): name is PolicyFile {
  return POLICY_FILES.some((entry) => entry === name);
}

/** The files a queue without an envelope reads from one directory, wherever its policy lies. */
const QUEUE_FILES: ReadonlySet<PolicyEntryName> = new Set([
  NODE_RUN_QUEUE_POLICY_FILE,
  OUTSIDE_QUEUE_POLICY_FILE,
]);

function activeDirectory(
  name: PolicyEntryName,
  directory: string,
  queueDir: string | null | undefined,
): string {
  return queueDir && QUEUE_FILES.has(name) ? queueDir : directory;
}

export function readOptionalPolicyText(file: string): Promise<string | null> {
  return orNullWhenAbsent(() => readFile(file, 'utf8'));
}

type PolicyCandidateRead =
  | { status: 'absent' }
  | { status: 'present'; text: string }
  | { status: 'refused'; said: string };

async function readPolicyCandidateText(
  name: PolicyEntryName,
  filePath: string,
): Promise<PolicyCandidateRead> {
  if (name === DEV_STAND_HOST_DEFAULTS_FILE || name === DEV_STAND_PARKING_FILE) {
    const refusalCode =
      name === DEV_STAND_PARKING_FILE
        ? 'dev-stand-parking-unreadable'
        : 'dev-stand-defaults-unreadable';
    const read = await readBoundedRegularFileNoFollow(filePath);
    if (read.status === 'absent') return { status: 'absent' };
    if (read.status === 'refused') {
      return {
        status: 'refused',
        said: `${refusalCode}: ${read.detail}`,
      };
    }
    try {
      return {
        status: 'present',
        text: new TextDecoder('utf-8', { fatal: true }).decode(read.bytes),
      };
    } catch {
      // tolerates: invalid UTF-8 bytes in dev-stand policy files become a structured policy refusal.
      return {
        status: 'refused',
        said: `${refusalCode}: ${filePath} is not valid UTF-8`,
      };
    }
  }
  const text = await readOptionalPolicyText(filePath);
  return text === null ? { status: 'absent' } : { status: 'present', text };
}

function writePolicyFile(file: string, text: string): Promise<void> {
  return writeFileAtomic(file, text, { mode: 0o644, durability: 'directory' });
}

function historyStamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Archive a replaced policy revision under `historyDir` and prune older snapshots beyond the cap. */
export async function archivePreviousPolicy(
  historyDir: string,
  entryName: PolicyEntryName,
  previousText: string,
  now: Date,
): Promise<string> {
  const name = entryName.replaceAll('/', '-');
  await mkdir(historyDir, { recursive: true });
  const baseStamp = historyStamp(now);
  let snapshotFile = path.join(historyDir, `${baseStamp}-${name}`);
  for (
    let suffix = 1;
    (await readOptionalPolicyText(snapshotFile)) !== null;
    suffix += 1
  ) {
    snapshotFile = path.join(historyDir, `${baseStamp}-${suffix}-${name}`);
  }
  await writePolicyFile(snapshotFile, previousText);
  const matching = ((await orNullWhenAbsent(() => readdir(historyDir))) ?? [])
    .filter((entry) => entry.endsWith(`-${name}`))
    .sort();
  for (const stale of matching.slice(
    0,
    Math.max(0, matching.length - MAX_HISTORY_SNAPSHOTS_PER_FILE),
  )) {
    await orNullWhenAbsent(() => unlink(path.join(historyDir, stale)));
  }
  return snapshotFile;
}

export async function installNodePolicyFile(
  entry: JudgedFile,
  to: string,
  historyDir: string | null,
  now: Date,
  originLabel: string,
): Promise<string[]> {
  const target = path.join(to, entry.name);
  const current = await readPolicyCandidateText(entry.name, target);
  const installed = current.status === 'present' ? current.text : null;
  if (installed === entry.text) return [`${target}: unchanged`];
  const lines: string[] = [];
  if (installed !== null && historyDir !== null) {
    const saved = await archivePreviousPolicy(historyDir, entry.name, installed, now);
    lines.push(`${entry.name}: previous revision saved to ${saved}`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writePolicyFile(target, entry.text);
  lines.push(`${target}: written from ${originLabel}`);
  return lines;
}

/** Judge one entry: a deployment binding by its path, any other file by its name. */
function judgePolicyEntry(
  name: PolicyEntryName,
  text: string,
  layoutFile: string,
  deps: Pick<NodePolicyDependencies, 'systemd'>,
): Promise<PolicyVerdict> {
  if (isPolicyFileName(name)) return judgeNodePolicyText(name, text, layoutFile, deps);
  return Promise.resolve(judgeDeploymentBindingText(text, name));
}

/** The deployment bindings a policy directory holds, by their paths under it. */
async function deploymentBindingEntries(directory: string): Promise<string[]> {
  const root = path.join(directory, DEPLOYMENT_BINDINGS_DIRECTORY);
  const entries: string[] = [];
  for (const project of ((await orNullWhenAbsent(() => readdir(root))) ?? []).sort())
    for (const file of (
      (await orNullWhenAbsent(() => readdir(path.join(root, project)))) ?? []
    ).sort())
      if (file.endsWith('.json'))
        entries.push(path.join(DEPLOYMENT_BINDINGS_DIRECTORY, project, file));
  return entries;
}

/** Every entry a policy directory may hold: the policy files, then its bindings. */
async function policyEntries(directory: string): Promise<PolicyEntryName[]> {
  return [...POLICY_FILES, ...(await deploymentBindingEntries(directory))];
}

/** Identify which node policy file a single `--file` candidate represents. */
function identifySinglePolicyFile(file: string, text: string): PolicyEntryName | null {
  const document = parsedJson(text);
  const tag =
    'notJson' in document ? null : PolicySchemaTagSchema.safeParse(document.json);
  if (tag?.success && tag.data.schema === 'deployment-binding/v1') {
    const binding = DeploymentBindingSchema.safeParse(
      'json' in document ? document.json : null,
    );
    return binding.success
      ? deploymentBindingRelativePath(binding.data)
      : path.join(DEPLOYMENT_BINDINGS_DIRECTORY, 'unplaced.json');
  }
  const mapped = tag?.success ? SCHEMA_TO_POLICY_FILE[tag.data.schema] : undefined;
  if (mapped !== undefined) return mapped;
  const base = path.basename(file);
  return isPolicyFileName(base) ? base : null;
}

/** Inspect and judge the machine's active policy files without writing anything. */
export async function showNodePolicy(
  request: NodePolicyShowRequest,
  deps: NodePolicyDependencies = {},
): Promise<{ exitCode: number; result: NodePolicyShowResult; lines: string[] }> {
  const files: NodePolicyShowEntry[] = [];
  const lines: string[] = [`config directory: ${request.configDir}`];
  for (const name of await policyEntries(request.configDir)) {
    const filePath = path.join(
      activeDirectory(name, request.configDir, request.queueDir),
      name,
    );
    const read = await readPolicyCandidateText(name, filePath);
    if (read.status === 'absent') {
      files.push({
        name,
        path: filePath,
        present: false,
        verdict: 'absent',
        said: 'not configured',
        document: null,
      });
      lines.push(`${name}: absent (${filePath})`);
      continue;
    }
    if (read.status === 'refused') {
      files.push({
        name,
        path: filePath,
        present: true,
        verdict: 'refused',
        said: read.said,
        document: null,
      });
      lines.push(`${name}: ${read.said}`);
      continue;
    }
    const verdict = await judgePolicyEntry(name, read.text, request.layout, deps);
    const parsed = parsedJson(read.text);
    files.push({
      name,
      path: filePath,
      present: true,
      ...verdict,
      document: 'notJson' in parsed ? null : parsed.json,
    });
    lines.push(`${name}: ${verdict.said}`);
  }
  return {
    exitCode: files.some((entry) => entry.verdict === 'refused') ? 1 : 0,
    result: {
      schema: 'node-policy-show/v1',
      configDir: request.configDir,
      layoutFile: request.layout,
      historyDir: request.historyDir,
      files,
    },
    lines,
  };
}

function failPolicy(...lines: string[]): { exitCode: number; lines: string[] } {
  return { exitCode: 1, lines };
}

/** Judge candidate policy file(s) on this machine, and in `write` mode install them atomically. */
export async function runNodePolicy(
  request: NodePolicyRequest,
  deps: NodePolicyDependencies = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const now = (deps.now ?? (() => new Date()))();
  const judged: JudgedFile[] = [];

  if (request.source.kind === 'file') {
    const read = await readBoundedRegularFileNoFollow(request.source.file);
    if (read.status === 'absent') {
      return failPolicy(
        `node-policy-source-absent: ${request.source.file} does not exist; nothing was written`,
      );
    }
    if (read.status === 'refused') {
      return failPolicy(
        `node-policy-source-unreadable: ${read.detail}; nothing was written`,
      );
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
    } catch {
      // tolerates: invalid UTF-8 bytes in a candidate policy file become a structured policy refusal.
      return failPolicy(
        `node-policy-source-unreadable: ${request.source.file} is not valid UTF-8; nothing was written`,
      );
    }
    const name = identifySinglePolicyFile(request.source.file, text);
    if (name === null) {
      return failPolicy(
        `node-policy-unknown-file: ${request.source.file} is neither a recognized policy schema nor named ${POLICY_FILES.join(' / ')}; nothing was written`,
      );
    }
    const verdict = await judgePolicyEntry(name, text, request.layout, deps);
    judged.push({ name, sourcePath: request.source.file, text, ...verdict });
  } else {
    const readDir =
      request.source.kind === 'in-place' ? request.to : request.source.directory;
    for (const name of await policyEntries(readDir)) {
      const sourcePath = path.join(
        request.source.kind === 'in-place'
          ? activeDirectory(name, readDir, request.queueDir)
          : readDir,
        name,
      );
      const read = await readPolicyCandidateText(name, sourcePath);
      if (read.status === 'absent') continue;
      if (read.status === 'refused') {
        judged.push({
          name,
          sourcePath,
          text: '',
          verdict: 'refused',
          said: read.said,
        });
        continue;
      }
      const verdict = await judgePolicyEntry(name, read.text, request.layout, deps);
      judged.push({ name, sourcePath, text: read.text, ...verdict });
    }
    if (judged.length === 0) {
      if (request.source.kind === 'in-place' && request.mode === 'check') {
        return {
          exitCode: 0,
          lines: [`unmanaged: no node policy files configured in ${readDir}`],
        };
      }
      return failPolicy(
        `node-policy-source-empty: ${readDir} holds neither ${POLICY_FILES.join(' nor ')}; nothing was written`,
      );
    }
  }

  const lines = judged.map((entry) => `${entry.name}: ${entry.said}`);
  if (judged.some((entry) => entry.verdict === 'refused')) {
    return failPolicy(
      ...lines,
      `node-policy-refused: nothing was written to ${request.to}`,
    );
  }

  for (const entry of judged) {
    const directory = activeDirectory(entry.name, request.to, request.queueDir);
    const target = path.join(directory, entry.name);
    if (request.source.kind === 'in-place') {
      lines.push(`${target}: active`);
    } else {
      const current = await readPolicyCandidateText(entry.name, target);
      const installed = current.status === 'present' ? current.text : null;
      if (installed === entry.text) lines.push(`${target}: unchanged`);
      else if (request.mode === 'check') {
        const diff = current.status === 'absent' ? 'absent' : 'differs';
        lines.push(`${target}: ${diff}; write would install ${entry.sourcePath}`);
      } else {
        const written = await installNodePolicyFile(
          entry,
          directory,
          request.historyDir,
          now,
          entry.sourcePath,
        );
        lines.push(...written);
      }
    }
  }
  return { exitCode: 0, lines };
}
