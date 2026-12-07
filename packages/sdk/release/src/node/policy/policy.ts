import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { NODE_RUN_ENVELOPE_FILE, NodeRunEnvelopeFileSchema } from '../run-policy.ts';
import {
  NODE_RUN_PRIORITIES_FILE,
  NodeRunPrioritiesFileSchema,
} from '../run-priorities.ts';
import {
  NODE_RUN_QUEUE_POLICY_FILE,
  NodeRunQueuePolicyFileSchema,
} from '../run-queue-policy.ts';
import { judgeEnvelopeAgainstLayout, readHostLayout } from './layout.ts';
import {
  judgeReleaseMemoryPolicy,
  RELEASE_MEMORY_FILE,
  type ReleaseMemoryPm2Probe,
  type ReleaseMemorySystemdProbe,
} from './release-memory-contract.ts';

/** Subdirectory under the node's state root where prior policy revisions are kept locally. */
export const NODE_POLICY_HISTORY_DIRECTORY = 'node-policy-history';

const MAX_HISTORY_SNAPSHOTS_PER_FILE = 50;

type PolicyFile =
  | typeof NODE_RUN_ENVELOPE_FILE
  | typeof NODE_RUN_QUEUE_POLICY_FILE
  | typeof RELEASE_MEMORY_FILE
  | typeof NODE_RUN_PRIORITIES_FILE;

const POLICY_FILES: readonly PolicyFile[] = [
  NODE_RUN_ENVELOPE_FILE,
  NODE_RUN_QUEUE_POLICY_FILE,
  RELEASE_MEMORY_FILE,
  NODE_RUN_PRIORITIES_FILE,
];

const SCHEMA_TO_POLICY_FILE: Readonly<Record<string, PolicyFile>> = {
  'node-run-envelope/v2': NODE_RUN_ENVELOPE_FILE,
  'node-run-queue/v1': NODE_RUN_QUEUE_POLICY_FILE,
  'release-memory/v1': RELEASE_MEMORY_FILE,
  'node-run-priorities/v1': NODE_RUN_PRIORITIES_FILE,
};

const PolicySchemaTagSchema = z.object({ schema: z.string() });

/** How `check` or `write` locates the candidate policy file(s) on this machine. */
export type NodePolicySource =
  | { kind: 'in-place' }
  | { kind: 'directory'; directory: string }
  | { kind: 'file'; file: string };

export interface NodePolicyRequest {
  mode: 'check' | 'write';
  source: NodePolicySource;
  to: string;
  layout: string;
  historyDir: string | null;
}

export interface NodePolicySetPatch {
  memoryMb?: number;
  concurrentRuns?: number;
  cpuPercent?: number;
  scratchMb?: number;
  slice?: string;
  slicePercent?: number;
}

export interface NodePolicySetRequest {
  to: string;
  layout: string;
  historyDir: string | null;
  check: boolean;
  patch: NodePolicySetPatch;
}

export interface NodePolicyShowRequest {
  configDir: string;
  layout: string;
  historyDir: string | null;
}

export interface NodePolicyDependencies {
  pm2?: ReleaseMemoryPm2Probe;
  systemd?: ReleaseMemorySystemdProbe;
  now?: () => Date;
}

interface JudgedFile {
  name: PolicyFile;
  sourcePath: string;
  verdict: 'sound' | 'refused';
  said: string;
  text: string;
}

export interface NodePolicyShowEntry {
  name: PolicyFile;
  path: string;
  present: boolean;
  verdict: 'absent' | 'sound' | 'refused';
  said: string;
  document: unknown;
}

export interface NodePolicyShowResult {
  schema: 'node-policy-show/v1';
  configDir: string;
  layoutFile: string;
  historyDir: string | null;
  files: NodePolicyShowEntry[];
}

function isPolicyFileName(name: string): name is PolicyFile {
  return POLICY_FILES.some((entry) => entry === name);
}

function readOptional(file: string): Promise<string | null> {
  return orNullWhenAbsent(() => readFile(file, 'utf8'));
}

function parsedJson(text: string): { json: unknown } | { notJson: string } {
  try {
    return { json: JSON.parse(text) };
  } catch (error) {
    return { notJson: error instanceof Error ? error.message : String(error) };
  }
}

function parsePolicyDocument<T>(
  text: string,
  schema: z.ZodType<T>,
  code: string,
  schemaName: string,
  subject = '',
): { ok: true; data: T } | { ok: false; refused: Pick<JudgedFile, 'verdict' | 'said'> } {
  const prefix = subject ? `${code}: ${subject} is ` : `${code}: `;
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      ok: false,
      refused: { verdict: 'refused', said: `${prefix}not JSON: ${document.notJson}` },
    };
  }
  const parsed = schema.safeParse(document.json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      refused: {
        verdict: 'refused',
        said: `${prefix}not a ${schemaName} document: ${detail}`,
      },
    };
  }
  return { ok: true, data: parsed.data };
}

async function judgePolicyText(
  name: PolicyFile,
  text: string,
  layoutFile: string,
  deps: Pick<NodePolicyDependencies, 'pm2' | 'systemd'>,
): Promise<Pick<JudgedFile, 'verdict' | 'said'>> {
  if (name === NODE_RUN_ENVELOPE_FILE) {
    const parsed = parsePolicyDocument(
      text,
      NodeRunEnvelopeFileSchema,
      'run-envelope-unreadable',
      'node-run-envelope/v2',
    );
    if (!parsed.ok) return parsed.refused;
    const layout = await readHostLayout(layoutFile);
    if (layout.status === 'refused') {
      return { verdict: 'refused', said: `${layout.reason}: ${layout.detail}` };
    }
    const fit = judgeEnvelopeAgainstLayout(parsed.data.policy, layout);
    return fit.status === 'fits'
      ? { verdict: 'sound', said: `fits: ${fit.detail}` }
      : { verdict: 'refused', said: `${fit.reason}: ${fit.detail}` };
  }
  if (name === NODE_RUN_QUEUE_POLICY_FILE) {
    const parsed = parsePolicyDocument(
      text,
      NodeRunQueuePolicyFileSchema,
      'run-queue-policy-unreadable',
      'node-run-queue/v1',
    );
    if (!parsed.ok) return parsed.refused;
    const { concurrentRuns, stateRoot } = parsed.data;
    return {
      verdict: 'sound',
      said: `serializes runs via file lock: ${concurrentRuns} concurrent run(s)${stateRoot ? ` in ${stateRoot}` : ''}`,
    };
  }
  if (name === NODE_RUN_PRIORITIES_FILE) {
    const parsed = parsePolicyDocument(
      text,
      NodeRunPrioritiesFileSchema,
      'run-priorities-unreadable',
      'node-run-priorities/v1',
    );
    if (!parsed.ok) return parsed.refused;
    const order =
      parsed.data.projects
        .map((entry) => `${entry.project} ${entry.priority}`)
        .join(', ') || 'no project first';
    return { verdict: 'sound', said: `orders the line: ${order}` };
  }
  return judgeReleaseMemoryPolicy(text, deps.pm2, deps.systemd);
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
  name: PolicyFile,
  previousText: string,
  now: Date,
): Promise<string> {
  await mkdir(historyDir, { recursive: true });
  const baseStamp = historyStamp(now);
  let snapshotFile = path.join(historyDir, `${baseStamp}-${name}`);
  for (let suffix = 1; (await readOptional(snapshotFile)) !== null; suffix += 1) {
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

async function installJudgedFile(
  entry: JudgedFile,
  to: string,
  historyDir: string | null,
  now: Date,
  originLabel: string,
): Promise<string[]> {
  const target = path.join(to, entry.name);
  const installed = await readOptional(target);
  if (installed === entry.text) return [`${target}: unchanged`];
  const lines: string[] = [];
  if (installed !== null && historyDir !== null) {
    const saved = await archivePreviousPolicy(historyDir, entry.name, installed, now);
    lines.push(`${entry.name}: previous revision saved to ${saved}`);
  }
  await mkdir(to, { recursive: true });
  await writePolicyFile(target, entry.text);
  lines.push(`${target}: written from ${originLabel}`);
  return lines;
}

/** Identify which node policy file a single `--file` candidate represents. */
function identifySinglePolicyFile(file: string, text: string): PolicyFile | null {
  const document = parsedJson(text);
  const tag =
    'notJson' in document ? null : PolicySchemaTagSchema.safeParse(document.json);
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
  for (const name of POLICY_FILES) {
    const filePath = path.join(request.configDir, name);
    const text = await readOptional(filePath);
    if (text === null) {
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
    const verdict = await judgePolicyText(name, text, request.layout, deps);
    const parsed = parsedJson(text);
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
    const text = await readOptional(request.source.file);
    if (text === null) {
      return failPolicy(
        `node-policy-source-absent: ${request.source.file} does not exist; nothing was written`,
      );
    }
    const name = identifySinglePolicyFile(request.source.file, text);
    if (name === null) {
      return failPolicy(
        `node-policy-unknown-file: ${request.source.file} is neither a recognized policy schema nor named ${POLICY_FILES.join(' / ')}; nothing was written`,
      );
    }
    const verdict = await judgePolicyText(name, text, request.layout, deps);
    judged.push({ name, sourcePath: request.source.file, text, ...verdict });
  } else {
    const readDir =
      request.source.kind === 'in-place' ? request.to : request.source.directory;
    for (const name of POLICY_FILES) {
      const sourcePath = path.join(readDir, name);
      const text = await readOptional(sourcePath);
      if (text === null) continue;
      const verdict = await judgePolicyText(name, text, request.layout, deps);
      judged.push({ name, sourcePath, text, ...verdict });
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
    const target = path.join(request.to, entry.name);
    if (request.source.kind === 'in-place') {
      lines.push(`${target}: active`);
    } else {
      const installed = await readOptional(target);
      if (installed === entry.text) lines.push(`${target}: unchanged`);
      else if (request.mode === 'check') {
        const diff = installed === null ? 'absent' : 'differs';
        lines.push(`${target}: ${diff}; write would install ${entry.sourcePath}`);
      } else {
        const written = await installJudgedFile(
          entry,
          request.to,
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

function patchEnvelopeDocument(
  existing: z.infer<typeof NodeRunEnvelopeFileSchema>,
  patch: NodePolicySetPatch,
) {
  const budget = { ...existing.policy.budget };
  if (patch.memoryMb !== undefined) budget.memoryMb = patch.memoryMb;
  if (patch.cpuPercent !== undefined) budget.cpuPercent = patch.cpuPercent;
  if (patch.scratchMb !== undefined) budget.scratchMb = patch.scratchMb;
  const policy = { ...existing.policy, budget };
  if (patch.concurrentRuns !== undefined) policy.concurrentRuns = patch.concurrentRuns;
  const systemManager = 'system';
  const placement: z.infer<typeof NodeRunEnvelopeFileSchema>['policy']['placement'] =
    existing.policy.placement !== undefined
      ? { ...existing.policy.placement }
      : patch.slice !== undefined
        ? { manager: systemManager, slice: patch.slice }
        : undefined;
  if (placement !== undefined) {
    if (patch.slice !== undefined) placement.slice = patch.slice;
    if (patch.slicePercent !== undefined) placement.slicePercent = patch.slicePercent;
    policy.placement = placement;
  }
  return { schema: existing.schema, policy };
}

/** Update numeric or slice fields in the machine's `run-envelope.json`, judging before any write. */
export async function setRunEnvelopePolicy(
  request: NodePolicySetRequest,
  deps: { now?: () => Date } = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const target = path.join(request.to, NODE_RUN_ENVELOPE_FILE);
  const currentText = await readOptional(target);
  const refusedNote = `node-policy-refused: nothing was written to ${request.to}`;
  if (currentText === null) {
    return failPolicy(
      `run-envelope-absent: ${target} does not exist; create a candidate file and run \`node-policy write --file <path>\` first`,
    );
  }
  const parsed = parsePolicyDocument(
    currentText,
    NodeRunEnvelopeFileSchema,
    'run-envelope-unreadable',
    'node-run-envelope/v2',
    target,
  );
  if (!parsed.ok) return failPolicy(parsed.refused.said, refusedNote);
  const nextDoc = patchEnvelopeDocument(parsed.data, request.patch);
  const nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
  const verdict = await judgePolicyText(
    NODE_RUN_ENVELOPE_FILE,
    nextText,
    request.layout,
    {},
  );
  const lines = [`${NODE_RUN_ENVELOPE_FILE}: ${verdict.said}`];
  if (verdict.verdict === 'refused') return failPolicy(...lines, refusedNote);
  if (currentText === nextText) {
    return { exitCode: 0, lines: [...lines, `${target}: unchanged`] };
  }
  if (request.check) {
    return {
      exitCode: 0,
      lines: [...lines, `${target}: differs; set without --check would update ${target}`],
    };
  }
  const now = (deps.now ?? (() => new Date()))();
  const entry: JudgedFile = {
    name: NODE_RUN_ENVELOPE_FILE,
    sourcePath: target,
    text: nextText,
    ...verdict,
  };
  const written = await installJudgedFile(
    entry,
    request.to,
    request.historyDir,
    now,
    'node-policy set',
  );
  return { exitCode: 0, lines: [...lines, ...written] };
}
