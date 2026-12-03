import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../src/canonical-json.ts';
import { isMissing } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import { readPlanTasks } from './plan-tasks.ts';

/**
 * Whether a tree stayed inside the stage that was authorized.
 *
 * "Only the schema" holds on an agent's word until something reads the tree. A list of every
 * permitted file does not survive the first real step of the work, and loosening it afterwards
 * makes it a formality, so the stage is declared by places: its task, what it may touch, what
 * it never may. The manifest of the original tree stays immutable evidence: a file the stage
 * does not cover must still have its original bytes.
 */

const LIST_BYTES = 64 * 1024 * 1024;

export const StageScopeDeclarationSchema = z.strictObject({
  schema: z.literal('stage-scope/v1'),
  /** The checked tree, relative to the declaring root. */
  source: z.string().min(1).default('.'),
  /** `{ files: [{ path, sha256 }] }`, the tree as it was before any stage. */
  manifest: z.string().min(1),
  backlogRoots: z.array(z.string().min(1)).min(1).default(['docs/backlog']),
  stage: z.strictObject({
    task: z.string().min(1),
    /** A path ending in `/` is a directory, anything else a path or a glob. */
    allowed: z
      .array(z.string().min(1))
      .min(
        1,
      ) /** Wins over `allowed`. A pattern with no `/` also matches a file name at any depth. */,
    forbidden: z.array(z.string().min(1)).default([]),
    /**
     * What git ignores and may stay on a working machine: `node_modules/`, `.env`. Everything
     * else git ignores is judged like any file, so editing `.gitignore` hides nothing.
     */
    local: z.array(z.string().min(1)).default([]),
    /** Files this stage promises exist. */
    required: z.array(z.string().min(1)).default([]),
    /** Manifest files this stage promises are gone. */
    removed: z.array(z.string().min(1)).default([]),
    moved: z
      .array(
        z.strictObject({
          from: z.string().min(1),
          to: z.string().min(1),
          sameBytes: z.boolean().default(false),
        }),
      )
      .default([]),
  }),
});
export type StageScopeDeclaration = z.infer<typeof StageScopeDeclarationSchema>;
type Stage = StageScopeDeclaration['stage'];

const ManifestSchema = z.object({
  files: z.array(z.object({ path: z.string(), sha256: z.string().length(64) })).min(1),
});

/** Brackets are literal: a route directory such as `[locale]` is a name, not a character class. */
const globOf = (pattern: string) => new Bun.Glob(pattern.replace(/[[\]]/g, '\\$&'));

function matches(pattern: string, file: string): boolean {
  if (pattern.endsWith('/')) {
    if (file.startsWith(pattern)) return true;
    return pattern.indexOf('/') === pattern.length - 1 && file.includes(`/${pattern}`);
  }
  if (file === pattern || globOf(pattern).match(file)) return true;
  return !pattern.includes('/') && globOf(pattern).match(path.posix.basename(file));
}

const matchesAny = (patterns: readonly string[], file: string): boolean =>
  patterns.some((pattern) => matches(pattern, file));

async function listed(source: string, args: string[]): Promise<string[] | null> {
  const output = await gitQuery(source, ['ls-files', '-z', ...args], LIST_BYTES);
  return output === null
    ? null
    : new TextDecoder().decode(output).split('\0').filter(Boolean);
}

const entryOf = (file: string) =>
  lstat(file).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });

/**
 * Everything in the tree except what git ignores and the stage calls local. A directory
 * stands for what git will not list inside it, a nested repository or a submodule, so it is
 * judged as an entry rather than dropped. A deleted tracked file stays in the index and is gone.
 */
async function treeFiles(
  source: string,
  local: readonly string[],
): Promise<string[] | null> {
  const seen = await listed(source, ['--cached', '--others', '--exclude-standard']);
  const ignored = await listed(source, [
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ]);
  if (seen === null || ignored === null) return null;
  const names = [...seen, ...ignored.filter((name) => !matchesAny(local, name))];
  const files: string[] = [];
  for (const name of new Set(names))
    if ((await entryOf(path.join(source, name))) !== null) files.push(name);
  return files;
}
/** Only a regular file has the bytes a manifest names: a link would let a protected path move. */
async function digestOf(file: string): Promise<string> {
  const entry = await entryOf(file);
  if (entry === null || !entry.isFile()) return 'not-a-regular-file';
  return sha256Hex(await readFile(file));
}

/** The verdict on a tree already read: `digest` answers for a file known to be present. */
export async function inspectStageTree(input: {
  stage: Stage;
  baseline: ReadonlyMap<string, string>;
  files: readonly string[];
  digest(file: string): Promise<string>;
}): Promise<string[]> {
  const { stage, baseline, digest } = input;
  const present = new Set(input.files);
  const findings: string[] = [];
  const movedFrom = new Map(stage.moved.map((move) => [move.from, move]));
  const movedTo = new Set(stage.moved.map((move) => move.to));
  for (const [file, sha256] of baseline) {
    if (movedFrom.has(file) || stage.removed.includes(file)) continue;
    const allowed = matchesAny(stage.allowed, file);
    if (!present.has(file)) {
      if (matchesAny(stage.forbidden, file))
        findings.push(`${file}: forbidden path removed`);
      else if (!allowed) findings.push(`${file}: a protected file is missing`);
      continue;
    }
    if ((await digest(file)) === sha256) continue;
    if (matchesAny(stage.forbidden, file))
      findings.push(`${file}: forbidden path changed`);
    else if (!allowed) findings.push(`${file}: changed outside the stage`);
  }
  for (const file of input.files) {
    if (baseline.has(file)) continue;
    if (matchesAny(stage.forbidden, file))
      findings.push(`${file}: forbidden path in the tree`);
    else if (movedTo.has(file)) continue;
    else if (!matchesAny(stage.allowed, file) && !stage.required.includes(file))
      findings.push(`${file}: outside the stage`);
  }
  for (const file of stage.required)
    if (!present.has(file)) findings.push(`${file}: required by the stage and missing`);
  for (const file of stage.removed) {
    if (matchesAny(stage.forbidden, file))
      findings.push(`${file}: forbidden path cannot be removed by the stage`);
    if (!baseline.has(file))
      findings.push(`${file}: removed by the stage, not in the manifest`);
    if (present.has(file))
      findings.push(`${file}: removed by the stage and still present`);
  }
  for (const move of stage.moved) {
    if (matchesAny(stage.forbidden, move.from))
      findings.push(`${move.from}: forbidden path cannot be moved by the stage`);
    if (matchesAny(stage.forbidden, move.to))
      findings.push(`${move.to}: forbidden path cannot be a move target`);
    if (!baseline.has(move.from))
      findings.push(`${move.from}: moved by the stage, not in the manifest`);
    if (present.has(move.from)) findings.push(`${move.from}: moved and still present`);
    if (!present.has(move.to)) {
      findings.push(`${move.to}: moved here and missing`);
      continue;
    }
    if (move.sameBytes && (await digest(move.to)) !== baseline.get(move.from))
      findings.push(`${move.to}: moved with its bytes changed`);
  }
  return findings;
}

/** Every finding of one declaration against the tree it names. */
export async function inspectStageScope(
  root: string,
  declaration: StageScopeDeclaration,
): Promise<{ findings: string[]; files: number }> {
  const source = path.resolve(root, declaration.source);
  const files = await treeFiles(source, declaration.stage.local);
  if (files === null)
    return { findings: [`${declaration.source}: not a git work tree`], files: 0 };
  if (files.length === 0)
    return { findings: [`${declaration.source}: the tree holds no files`], files: 0 };
  const manifest = ManifestSchema.parse(
    JSON.parse(await readFile(path.join(root, declaration.manifest), 'utf8')),
  );
  const { tasks } = await readPlanTasks(root, declaration.backlogRoots);
  const task = tasks.find((candidate) => candidate.file === declaration.stage.task);
  const findings = await inspectStageTree({
    stage: declaration.stage,
    baseline: new Map(manifest.files.map((file) => [file.path, file.sha256])),
    files,
    digest: (file) => digestOf(path.join(source, file)),
  });
  if (task === undefined)
    findings.unshift(
      `${declaration.stage.task}: the stage names no task of this backlog`,
    );
  else if (task.stage === 'done' || task.stage === 'icebox')
    findings.unshift(`${declaration.stage.task}: the stage's task is ${task.stage}`);
  return { findings, files: files.length };
}
