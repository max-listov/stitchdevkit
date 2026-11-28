import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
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
  RELEASE_MEMORY_FILE,
  ReleaseMemoryFileSchema,
  type ReleaseMemoryPm2Probe,
  readSystemPm2Held,
  releaseMemoryListDrift,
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

const PolicySchemaTagSchema = z.object({
  schema: z.string(),
});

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

const DEFAULT_PM2: ReleaseMemoryPm2Probe = {
  held: readSystemPm2Held,
};

function isPolicyFileName(name: string): name is PolicyFile {
  return (
    name === NODE_RUN_ENVELOPE_FILE ||
    name === NODE_RUN_QUEUE_POLICY_FILE ||
    name === RELEASE_MEMORY_FILE ||
    name === NODE_RUN_PRIORITIES_FILE
  );
}

async function readOptional(file: string): Promise<string | null> {
  return await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
}

function parsedJson(text: string): { json: unknown } | { notJson: string } {
  try {
    return { json: JSON.parse(text) };
  } catch (error) {
    return { notJson: error instanceof Error ? error.message : String(error) };
  }
}

function formatZodIssues(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`)
    .join('; ');
}

async function judgeEnvelope(
  text: string,
  layoutFile: string,
): Promise<Pick<JudgedFile, 'verdict' | 'said'>> {
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      verdict: 'refused',
      said: `run-envelope-unreadable: not JSON: ${document.notJson}`,
    };
  }
  const parsed = NodeRunEnvelopeFileSchema.safeParse(document.json);
  if (!parsed.success) {
    return {
      verdict: 'refused',
      said: `run-envelope-unreadable: not a node-run-envelope/v2 document: ${formatZodIssues(parsed.error)}`,
    };
  }
  const layout = await readHostLayout(layoutFile);
  if (layout.status === 'refused') {
    return { verdict: 'refused', said: `${layout.reason}: ${layout.detail}` };
  }
  const fit = judgeEnvelopeAgainstLayout(parsed.data.policy, layout);
  return fit.status === 'fits'
    ? { verdict: 'sound', said: `fits: ${fit.detail}` }
    : { verdict: 'refused', said: `${fit.reason}: ${fit.detail}` };
}

async function judgeReleaseMemory(
  text: string,
  pm2: ReleaseMemoryPm2Probe,
): Promise<Pick<JudgedFile, 'verdict' | 'said'>> {
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      verdict: 'refused',
      said: `release-memory-unreadable: not JSON: ${document.notJson}`,
    };
  }
  const parsed = ReleaseMemoryFileSchema.safeParse(document.json);
  if (!parsed.success) {
    return {
      verdict: 'refused',
      said: `release-memory-unreadable: not a release-memory/v1 document: ${formatZodIssues(parsed.error)}`,
    };
  }
  if ((await pm2.held()) === null) {
    return {
      verdict: 'refused',
      said: 'release-memory-unjudged: PM2 cannot be read, so whether the list names its stands cannot be judged',
    };
  }
  const drift = await releaseMemoryListDrift(parsed.data, pm2);
  if (drift !== null) {
    return { verdict: 'refused', said: `release-memory-drift: ${drift.said}` };
  }
  const kept = parsed.data.keepPm2?.length ?? 0;
  return {
    verdict: 'sound',
    said: `names every stand PM2 holds: ${parsed.data.pausePm2.length} paused by a release, ${kept} kept running`,
  };
}

function judgeRunPriorities(text: string): Pick<JudgedFile, 'verdict' | 'said'> {
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      verdict: 'refused',
      said: `run-priorities-unreadable: not JSON: ${document.notJson}`,
    };
  }
  const parsed = NodeRunPrioritiesFileSchema.safeParse(document.json);
  if (!parsed.success) {
    return {
      verdict: 'refused',
      said: `run-priorities-unreadable: not a node-run-priorities/v1 document: ${formatZodIssues(parsed.error)}`,
    };
  }
  return {
    verdict: 'sound',
    said: `orders the line: ${parsed.data.projects.map((entry) => `${entry.project} ${entry.priority}`).join(', ') || 'no project first'}`,
  };
}

function judgeRunQueuePolicy(text: string): Pick<JudgedFile, 'verdict' | 'said'> {
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      verdict: 'refused',
      said: `run-queue-policy-unreadable: not JSON: ${document.notJson}`,
    };
  }
  const parsed = NodeRunQueuePolicyFileSchema.safeParse(document.json);
  if (!parsed.success) {
    return {
      verdict: 'refused',
      said: `run-queue-policy-unreadable: not a node-run-queue/v1 document: ${formatZodIssues(parsed.error)}`,
    };
  }
  return {
    verdict: 'sound',
    said: `serializes runs via file lock: ${parsed.data.concurrentRuns} concurrent run(s)${parsed.data.stateRoot ? ` in ${parsed.data.stateRoot}` : ''}`,
  };
}

async function judgePolicyText(
  name: PolicyFile,
  text: string,
  layoutFile: string,
  pm2: ReleaseMemoryPm2Probe,
): Promise<Pick<JudgedFile, 'verdict' | 'said'>> {
  if (name === NODE_RUN_ENVELOPE_FILE) return judgeEnvelope(text, layoutFile);
  if (name === NODE_RUN_QUEUE_POLICY_FILE) return judgeRunQueuePolicy(text);
  if (name === NODE_RUN_PRIORITIES_FILE) return judgeRunPriorities(text);
  return judgeReleaseMemory(text, pm2);
}

function historyStamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

async function archivePreviousPolicy(
  historyDir: string,
  name: PolicyFile,
  previousText: string,
  now: Date,
): Promise<string> {
  await mkdir(historyDir, { recursive: true });
  const baseStamp = historyStamp(now);
  let snapshotFile = path.join(historyDir, `${baseStamp}-${name}`);
  let suffix = 1;
  while ((await readOptional(snapshotFile)) !== null) {
    snapshotFile = path.join(historyDir, `${baseStamp}-${suffix}-${name}`);
    suffix += 1;
  }
  await writeFileAtomic(snapshotFile, previousText, {
    mode: 0o644,
    durability: 'directory',
  });
  const suffixTag = `-${name}`;
  const entries = (await orNullWhenAbsent(() => readdir(historyDir))) ?? [];
  const matching = entries.filter((entry) => entry.endsWith(suffixTag)).sort();
  if (matching.length > MAX_HISTORY_SNAPSHOTS_PER_FILE) {
    const excess = matching.slice(0, matching.length - MAX_HISTORY_SNAPSHOTS_PER_FILE);
    for (const stale of excess) {
      await orNullWhenAbsent(() => unlink(path.join(historyDir, stale)));
    }
  }
  return snapshotFile;
}

async function installJudgedFile(input: {
  entry: JudgedFile;
  to: string;
  historyDir: string | null;
  now: Date;
  originLabel: string;
}): Promise<string[]> {
  const target = path.join(input.to, input.entry.name);
  const installed = await readOptional(target);
  if (installed === input.entry.text) {
    return [`${target}: unchanged`];
  }
  const lines: string[] = [];
  if (installed !== null && input.historyDir !== null) {
    const saved = await archivePreviousPolicy(
      input.historyDir,
      input.entry.name,
      installed,
      input.now,
    );
    lines.push(`${input.entry.name}: previous revision saved to ${saved}`);
  }
  await mkdir(input.to, { recursive: true });
  await writeFileAtomic(target, input.entry.text, {
    mode: 0o644,
    durability: 'directory',
  });
  lines.push(`${target}: written from ${input.originLabel}`);
  return lines;
}

/** Identify which node policy file a single `--file` candidate represents. */
function identifySinglePolicyFile(file: string, text: string): PolicyFile | null {
  const document = parsedJson(text);
  if (!('notJson' in document)) {
    const tag = PolicySchemaTagSchema.safeParse(document.json);
    if (tag.success) {
      const mapped = SCHEMA_TO_POLICY_FILE[tag.data.schema];
      if (mapped !== undefined) return mapped;
    }
  }
  const base = path.basename(file);
  return isPolicyFileName(base) ? base : null;
}

/** Inspect and judge the machine's active policy files without writing anything. */
export async function showNodePolicy(
  request: NodePolicyShowRequest,
  deps: NodePolicyDependencies = {},
): Promise<{ exitCode: number; result: NodePolicyShowResult; lines: string[] }> {
  const pm2 = deps.pm2 ?? DEFAULT_PM2;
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
    const verdict = await judgePolicyText(name, text, request.layout, pm2);
    const parsed = parsedJson(text);
    files.push({
      name,
      path: filePath,
      present: true,
      verdict: verdict.verdict,
      said: verdict.said,
      document: 'notJson' in parsed ? null : parsed.json,
    });
    lines.push(`${name}: ${verdict.said}`);
  }
  const hasRefusal = files.some((entry) => entry.verdict === 'refused');
  return {
    exitCode: hasRefusal ? 1 : 0,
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

/** Judge candidate policy file(s) on this machine, and in `write` mode install them atomically. */
export async function runNodePolicy(
  request: NodePolicyRequest,
  deps: NodePolicyDependencies = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const pm2 = deps.pm2 ?? DEFAULT_PM2;
  const now = (deps.now ?? (() => new Date()))();
  const judged: JudgedFile[] = [];

  if (request.source.kind === 'file') {
    const text = await readOptional(request.source.file);
    if (text === null) {
      return {
        exitCode: 1,
        lines: [
          `node-policy-source-absent: ${request.source.file} does not exist; nothing was written`,
        ],
      };
    }
    const name = identifySinglePolicyFile(request.source.file, text);
    if (name === null) {
      return {
        exitCode: 1,
        lines: [
          `node-policy-unknown-file: ${request.source.file} is neither a recognized policy schema nor named ${POLICY_FILES.join(' / ')}; nothing was written`,
        ],
      };
    }
    const verdict = await judgePolicyText(name, text, request.layout, pm2);
    judged.push({ name, sourcePath: request.source.file, text, ...verdict });
  } else {
    const readDir =
      request.source.kind === 'in-place' ? request.to : request.source.directory;
    for (const name of POLICY_FILES) {
      const sourcePath = path.join(readDir, name);
      const text = await readOptional(sourcePath);
      if (text === null) continue;
      const verdict = await judgePolicyText(name, text, request.layout, pm2);
      judged.push({ name, sourcePath, text, ...verdict });
    }
    if (judged.length === 0) {
      if (request.source.kind === 'in-place' && request.mode === 'check') {
        return {
          exitCode: 0,
          lines: [`unmanaged: no node policy files configured in ${readDir}`],
        };
      }
      return {
        exitCode: 1,
        lines: [
          `node-policy-source-empty: ${readDir} holds neither ${POLICY_FILES.join(' nor ')}; nothing was written`,
        ],
      };
    }
  }

  const lines = judged.map((entry) => `${entry.name}: ${entry.said}`);
  if (judged.some((entry) => entry.verdict === 'refused')) {
    return {
      exitCode: 1,
      lines: [...lines, `node-policy-refused: nothing was written to ${request.to}`],
    };
  }

  for (const entry of judged) {
    const target = path.join(request.to, entry.name);
    if (request.source.kind === 'in-place') {
      lines.push(`${target}: active`);
      continue;
    }
    const installed = await readOptional(target);
    if (installed === entry.text) {
      lines.push(`${target}: unchanged`);
      continue;
    }
    if (request.mode === 'check') {
      lines.push(
        `${target}: ${installed === null ? 'absent' : 'differs'}; write would install ${entry.sourcePath}`,
      );
      continue;
    }
    lines.push(
      ...(await installJudgedFile({
        entry,
        to: request.to,
        historyDir: request.historyDir,
        now,
        originLabel: entry.sourcePath,
      })),
    );
  }
  return { exitCode: 0, lines };
}

/** Update numeric or slice fields in the machine's `run-envelope.json`, judging before any write. */
export async function setRunEnvelopePolicy(
  request: NodePolicySetRequest,
  deps: { now?: () => Date } = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const target = path.join(request.to, NODE_RUN_ENVELOPE_FILE);
  const currentText = await readOptional(target);
  if (currentText === null) {
    return {
      exitCode: 1,
      lines: [
        `run-envelope-absent: ${target} does not exist; create a candidate file and run \`node-policy write --file <path>\` first`,
      ],
    };
  }
  const document = parsedJson(currentText);
  if ('notJson' in document) {
    return {
      exitCode: 1,
      lines: [
        `run-envelope-unreadable: ${target} is not JSON: ${document.notJson}`,
        `node-policy-refused: nothing was written to ${request.to}`,
      ],
    };
  }
  const parsed = NodeRunEnvelopeFileSchema.safeParse(document.json);
  if (!parsed.success) {
    return {
      exitCode: 1,
      lines: [
        `run-envelope-unreadable: ${target} is not a node-run-envelope/v2 document: ${formatZodIssues(parsed.error)}`,
        `node-policy-refused: nothing was written to ${request.to}`,
      ],
    };
  }

  const existing = parsed.data;
  const systemManager = 'system';
  const nextPlacement =
    request.patch.slice === undefined && request.patch.slicePercent === undefined
      ? existing.policy.placement
      : existing.policy.placement === undefined
        ? request.patch.slice === undefined
          ? undefined
          : {
              manager: systemManager,
              slice: request.patch.slice,
              ...(request.patch.slicePercent === undefined
                ? {}
                : { slicePercent: request.patch.slicePercent }),
            }
        : {
            ...existing.policy.placement,
            ...(request.patch.slice === undefined ? {} : { slice: request.patch.slice }),
            ...(request.patch.slicePercent === undefined
              ? {}
              : { slicePercent: request.patch.slicePercent }),
          };

  const nextDocument = {
    schema: existing.schema,
    policy: {
      ...existing.policy,
      budget: {
        ...existing.policy.budget,
        ...(request.patch.memoryMb === undefined
          ? {}
          : { memoryMb: request.patch.memoryMb }),
        ...(request.patch.cpuPercent === undefined
          ? {}
          : { cpuPercent: request.patch.cpuPercent }),
        ...(request.patch.scratchMb === undefined
          ? {}
          : { scratchMb: request.patch.scratchMb }),
      },
      ...(request.patch.concurrentRuns === undefined
        ? {}
        : { concurrentRuns: request.patch.concurrentRuns }),
      ...(nextPlacement === undefined ? {} : { placement: nextPlacement }),
    },
  };

  const nextText = `${JSON.stringify(nextDocument, null, 2)}\n`;
  const verdict = await judgeEnvelope(nextText, request.layout);
  const lines = [`${NODE_RUN_ENVELOPE_FILE}: ${verdict.said}`];
  if (verdict.verdict === 'refused') {
    return {
      exitCode: 1,
      lines: [...lines, `node-policy-refused: nothing was written to ${request.to}`],
    };
  }
  if (currentText === nextText) {
    lines.push(`${target}: unchanged`);
    return { exitCode: 0, lines };
  }
  if (request.check) {
    lines.push(`${target}: differs; set without --check would update ${target}`);
    return { exitCode: 0, lines };
  }
  const now = (deps.now ?? (() => new Date()))();
  lines.push(
    ...(await installJudgedFile({
      entry: {
        name: NODE_RUN_ENVELOPE_FILE,
        sourcePath: target,
        text: nextText,
        ...verdict,
      },
      to: request.to,
      historyDir: request.historyDir,
      now,
      originLabel: 'node-policy set',
    })),
  );
  return { exitCode: 0, lines };
}
