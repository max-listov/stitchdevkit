import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { statOrNull } from '../../src/fs-presence.ts';
import {
  fieldOf,
  frontmatterOf,
  isArchivedBacklogFile,
  precedes,
} from './backlog-contract-corpus.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { stampInstant } from './document-time.ts';
import { type DocumentVocabulary, labelWithColon } from './document-vocabulary.ts';
import { gitQuery } from './git-query.ts';
import { stripPathLocator } from './rule-links.ts';
import { parseTaskBody, type TaskBodyField, type TaskBodyItem } from './task-body.ts';
import { owesTaskRule } from './task-body-evidence.ts';
import {
  describeUnresolvedPath,
  type WorkspacePathResolver,
  workspacePathResolver,
} from './task-body-evidence-packages.ts';

/**
 * Filesystem and Git working-tree evidence checks for ticked task items:
 * - `evidence-paths-exist`: repository-relative file/test paths cited in the plan and acceptance
 *   evidence exist in the tree, or in its Git history when the work removed them;
 * - `edited-after-completed`: non-blocking warning when a dirty working-tree code file cited in
 *   the plan evidence of a closed `done/` task has an `mtime` strictly after the minute of `completed`.
 */

const GIT_STATUS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const ONE_MINUTE_MS = 60_000;
const BACKTICK_SPAN = /`([^`\n]+)`/g;
const COMMAND_LEADERS = new Set(['bun', 'node', 'tsc', 'biome', 'bash', 'sh', 'git']);
const COMMAND_VALUE_FLAGS = new Set([
  '-t',
  '--test-name-pattern',
  '--filter',
  '-e',
  '-m',
]);
const COMMAND_TOKEN = /"[^"]*"|'[^']*'|\S+/g;
const EVIDENCE_FILE_EXTENSION =
  /\.(?:[cm]?[jt]sx?|jsonc?|md|grit|sql|prisma|ya?ml|toml|sh|css|html|rs|py|c|h|swift|txt)$/i;
const PRIVATE_ONLY_DOC_SUBDIRS = ['evidence', 'research', 'decisions', 'outbox'];
const GIT_LOG_MAX_OUTPUT_BYTES = 4096;

function normalizePathCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const beforeTestCase = trimmed.includes('::')
    ? (trimmed.split('::')[0] ?? '')
    : trimmed;
  if (
    beforeTestCase === '' ||
    /[\s*<>{}$]/.test(beforeTestCase) ||
    /^(?:https?:|file:|\/|~|@)/.test(beforeTestCase)
  )
    return null;
  const cleaned = stripPathLocator(beforeTestCase).replace(/^\.\//, '');
  if (cleaned === '' || cleaned.includes(':') || cleaned.split('/').includes('..'))
    return null;
  if (!cleaned.includes('/') || !EVIDENCE_FILE_EXTENSION.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extracts repository-relative file and test paths quoted in plan and acceptance evidence.
 *
 * Handles plain paths (`src/a.ts:10-20`, `tests/a.test.ts::case name`) and file arguments
 * inside backticked command invocations (`bun test tests/a.test.ts`), while ignoring URLs,
 * scoped packages (`@scope/pkg.js`), absolute paths, templates and cross-repo keys. What the
 * sentence around a path says about it is not read: whether a path the work removed was real
 * is a question for the repository's history (`inspectEvidencePaths`).
 */
function extractEvidencePaths(value: string): string[] {
  const paths = new Set<string>();
  for (const match of value.matchAll(BACKTICK_SPAN)) {
    const raw = (match[1] ?? '').trim();
    if (raw === '') continue;
    const direct = normalizePathCandidate(raw);
    if (direct !== null) {
      paths.add(direct);
      continue;
    }
    const tokens = raw.match(COMMAND_TOKEN) ?? [];
    if (tokens.length > 1 && COMMAND_LEADERS.has(tokens[0] ?? '')) {
      if (
        tokens.some(
          (token) => token === '--cwd' || token === '-C' || token.startsWith('--cwd='),
        )
      )
        continue;
      let skipNext = false;
      for (const token of tokens.slice(1)) {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (COMMAND_VALUE_FLAGS.has(token)) {
          skipNext = true;
          continue;
        }
        if (token.startsWith('-')) continue;
        const fromArg = normalizePathCandidate(token.replace(/^['"]|['"]$/g, ''));
        if (fromArg !== null) paths.add(fromArg);
      }
    }
  }
  return [...paths];
}

/**
 * Whether a cited path is unambiguously owned by a private workspace that declares a
 * paired `source` repository.
 *
 * Private workspaces and their paired source repositories frequently share top-level
 * directory names (`docs/`, `scripts/`), while `packages/`, `src/`, `test/` and
 * `<source.documentationRoot>/architecture/` belong to the paired source checkout.
 * Restricting disk checks to backlog roots and private documentation/data prefixes
 * avoids false refusals on source-repository files while still catching dead local
 * workspace links (`docs/research/...`, `docs/evidence/...`, `docs/decisions/...`).
 */
function belongsToPairedPrivateWorkspace(input: {
  candidate: string;
  backlogRoots: readonly string[];
  documentationRoots: readonly string[];
  sourceDocumentationRoot?: string;
  privateSubdirs: ReadonlySet<string>;
}): boolean {
  const { candidate, backlogRoots, documentationRoots, sourceDocumentationRoot } = input;
  if (backlogRoots.some((root) => candidate.startsWith(`${root}/`))) return true;
  for (const docRoot of documentationRoots) {
    if (!candidate.startsWith(`${docRoot}/`)) continue;
    if (sourceDocumentationRoot !== undefined && docRoot === sourceDocumentationRoot) {
      return [...input.privateSubdirs].some((subdir) =>
        candidate.startsWith(`${subdir}/`),
      );
    }
    return true;
  }
  return false;
}

/**
 * The private-only folders this workspace actually keeps under the shared documentation root.
 *
 * Where a project keeps, say, its decision records is the project's choice: a workspace without
 * `docs/decisions/` keeps them in its source, and a cited record there is not a dead local link.
 */
async function localPrivateSubdirs(
  root: string,
  sourceDocumentationRoot: string | undefined,
): Promise<Set<string>> {
  const present = new Set<string>();
  if (sourceDocumentationRoot === undefined) return present;
  for (const subdir of PRIVATE_ONLY_DOC_SUBDIRS) {
    const relative = `${sourceDocumentationRoot}/${subdir}`;
    if ((await statOrNull(path.join(root, relative)))?.isDirectory())
      present.add(relative);
  }
  return present;
}

/**
 * A backlog task path names the task, and its stage folder is a snapshot: the task moves on
 * and the path in an older record goes stale. The task exists when its name does, in any stage.
 */
function namesExistingTask(input: {
  candidate: string;
  backlogRoots: readonly string[];
  taskNames: ReadonlySet<string> | undefined;
}): boolean {
  if (input.taskNames === undefined || !input.candidate.endsWith('.md')) return false;
  if (!input.backlogRoots.some((root) => input.candidate.startsWith(`${root}/`)))
    return false;
  return input.taskNames.has(path.basename(input.candidate));
}

async function existsInsideRealRoot(
  realRoot: string,
  candidate: string,
): Promise<boolean> {
  const absolute = path.resolve(realRoot, candidate);
  if (!absolute.startsWith(`${realRoot}${path.sep}`)) return false;
  if ((await statOrNull(absolute)) === null) return false;
  try {
    const realTarget = await realpath(absolute);
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    // tolerates: a broken symlink or disappeared path; treated as absent.
    return false;
  }
}

function collectEvidenceFields(
  items: readonly TaskBodyItem[],
  sections: ReadonlySet<'plan' | 'acceptance'>,
): { expected: 'done' | 'verified'; field: TaskBodyField }[] {
  const collected: { expected: 'done' | 'verified'; field: TaskBodyField }[] = [];
  for (const item of items) {
    if (item.section !== 'plan' && item.section !== 'acceptance') continue;
    if (!sections.has(item.section)) continue;
    const expected = item.section === 'plan' ? 'done' : 'verified';
    if (item.state === 'done') {
      for (const field of item.fields)
        if (field.key === expected) collected.push({ expected, field });
    }
    for (const step of item.steps) {
      if (!step.done) continue;
      for (const field of step.fields)
        if (field.key === expected) collected.push({ expected, field });
    }
  }
  return collected;
}

/**
 * Whether the repository's history holds `candidate`: a commit reachable from `HEAD` touched it.
 *
 * A path the work removed is the result of the work, not a file it left behind, and the fact
 * that it was real is in the history, not in the words around it. Outside a work tree, or with
 * no commits, Git cannot answer and the path counts as absent.
 */
async function inHistory(realRoot: string, candidate: string): Promise<boolean> {
  const output = await gitQuery(
    realRoot,
    ['log', '-1', '--format=%H', '--', candidate],
    GIT_LOG_MAX_OUTPUT_BYTES,
  );
  return output !== null && new TextDecoder().decode(output).trim() !== '';
}

/** Real under `root`: in its tree, or in the history of its repository. */
async function presentIn(root: string, candidate: string): Promise<boolean> {
  return (
    (await existsInsideRealRoot(root, candidate)) || (await inHistory(root, candidate))
  );
}

/** One resolver per source checkout of an inspection, so its packages and files are read once. */
const sourceResolvers = new WeakMap<object, WorkspacePathResolver>();

/**
 * Verifies every repository-relative file or test path cited in plan and acceptance evidence:
 * present in the tree, a task of the backlog by name, or a path the repository's history holds.
 * A path written from the root of a workspace package is the package's path when exactly one
 * package holds it; otherwise the refusal names the full paths it may have meant.
 */
export async function inspectEvidencePaths(input: {
  root: string;
  file: string;
  items: readonly TaskBodyItem[];
  backlogRoots: readonly string[];
  documentationRoots: readonly string[];
  pairedSource?: { documentationRoot?: string };
  /** Basenames of every task in the backlog, any stage; a task path resolves by its name. */
  taskNames?: ReadonlySet<string>;
  /**
   * The checkout of the paired source repository, when it was found: a path the workspace does
   * not own is checked there, against its tree and its history, and then in the workspace itself,
   * instead of passed over.
   */
  sourceCheckout?: { readonly root: string; readonly repositoryId: string };
  vocabulary: DocumentVocabulary;
}): Promise<BacklogFinding[]> {
  const realRoot = await realpath(path.resolve(input.root));
  const localResolver = workspacePathResolver(realRoot, presentIn);
  const findings: BacklogFinding[] = [];
  const entries = collectEvidenceFields(input.items, new Set(['plan', 'acceptance']));
  const privateSubdirs =
    input.pairedSource === undefined
      ? new Set<string>()
      : await localPrivateSubdirs(realRoot, input.pairedSource.documentationRoot);
  for (const { expected, field } of entries) {
    for (const candidate of extractEvidencePaths(field.value)) {
      if (
        input.pairedSource !== undefined &&
        !belongsToPairedPrivateWorkspace({
          candidate,
          backlogRoots: input.backlogRoots,
          documentationRoots: input.documentationRoots,
          sourceDocumentationRoot: input.pairedSource.documentationRoot,
          privateSubdirs,
        })
      ) {
        const source = input.sourceCheckout;
        if (source === undefined) continue;
        if (await presentIn(source.root, candidate)) continue;
        let resolver = sourceResolvers.get(source);
        if (resolver === undefined) {
          resolver = workspacePathResolver(source.root, presentIn);
          sourceResolvers.set(source, resolver);
        }
        const resolution = await resolver.resolve(candidate);
        if (resolution.status === 'package') continue;
        /* The workspace keeps scripts and tests of its own, under the same folder names as its source. */
        if (await presentIn(realRoot, candidate)) continue;
        if ((await localResolver.resolve(candidate)).status === 'package') continue;
        findings.push({
          file: input.file,
          line: field.line,
          token: candidate,
          reason: 'evidence-paths-exist',
          hint: `\`${labelWithColon(input.vocabulary, expected)}\` cites \`${candidate}\`, which the paired source repository ${source.repositoryId} neither holds in its checkout (${source.root}) nor in its Git history${describeUnresolvedPath(resolution)}, and this repository does not hold it either. Cite the file or test the work made, under the name it has there`,
          repairable: false,
        });
        continue;
      }
      if (
        namesExistingTask({
          candidate,
          backlogRoots: input.backlogRoots,
          taskNames: input.taskNames,
        })
      )
        continue;
      if (await presentIn(realRoot, candidate)) continue;
      const resolution = await localResolver.resolve(candidate);
      if (resolution.status === 'package') continue;
      findings.push({
        file: input.file,
        line: field.line,
        token: candidate,
        reason: 'evidence-paths-exist',
        hint: `\`${labelWithColon(input.vocabulary, expected)}\` cites \`${candidate}\`, which neither exists in this repository nor appears in its Git history${describeUnresolvedPath(resolution)}. Fix the path or cite the actual file or test`,
        repairable: false,
      });
    }
  }
  return findings;
}

/**
 * Returns paths relative to `root` currently modified or untracked in the Git working
 * tree, or `null` when `root` is not inside a Git work tree.
 */
export async function dirtyWorkingTreeFiles(root: string): Promise<Set<string> | null> {
  const inside = await gitQuery(
    root,
    ['rev-parse', '--is-inside-work-tree'],
    GIT_STATUS_MAX_OUTPUT_BYTES,
  );
  if (inside === null || new TextDecoder().decode(inside).trim() !== 'true') return null;
  const topOutput = await gitQuery(
    root,
    ['rev-parse', '--show-toplevel'],
    GIT_STATUS_MAX_OUTPUT_BYTES,
  );
  if (topOutput === null) return null;
  const topLevel = await realpath(new TextDecoder().decode(topOutput).trim());
  const realRoot = await realpath(path.resolve(root));
  const output = await gitQuery(
    root,
    ['status', '--porcelain=v1', '-z', '-uall'],
    GIT_STATUS_MAX_OUTPUT_BYTES,
  );
  if (output === null) return null;
  const dirty = new Set<string>();
  const entries = new TextDecoder().decode(output).split('\0');
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const repoRelative = entry.slice(3).replaceAll('\\', '/');
    if (repoRelative !== '') {
      const absolute = path.resolve(topLevel, repoRelative);
      const fromRoot = path.relative(realRoot, absolute).replaceAll('\\', '/');
      if (fromRoot !== '' && !fromRoot.startsWith('../') && fromRoot !== '..')
        dirty.add(fromRoot);
    }
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  return dirty;
}

/**
 * Warns when a dirty working-tree code file cited in the plan evidence of a closed `done/` task
 * has an `mtime` after the minute of `completed`. Silent outside a Git work tree so
 * copied/archived trees never produce false working-tree warnings.
 */
export async function inspectEditedAfterCompleted(input: {
  root: string;
  taskTexts: ReadonlyMap<string, string>;
  backlogRoots: readonly string[];
  since: string | undefined;
  dirtyFiles: ReadonlySet<string> | null;
  vocabulary: DocumentVocabulary;
}): Promise<BacklogFinding[]> {
  if (
    input.since === undefined ||
    input.dirtyFiles === null ||
    input.dirtyFiles.size === 0
  )
    return [];
  const realRoot = await realpath(path.resolve(input.root));
  const warnings: BacklogFinding[] = [];
  for (const [file, text] of input.taskTexts) {
    if (!isArchivedBacklogFile(file, input.backlogRoots)) continue;
    const completed = fieldOf(text, 'completed');
    if (completed === null) continue;
    const completedMs = stampInstant(completed);
    if (completedMs === null) continue;
    const participants = participantsOf(frontmatterOf(text));
    if (
      !owesTaskRule(text, { since: input.since, participants }) &&
      precedes(completed, input.since)
    )
      continue;
    /* Minute-precision stamp `HH:MM` covers [HH:MM:00.000, HH:MM:59.999]; >= +60s is strictly later. */
    const cutoffMs = completedMs + ONE_MINUTE_MS;
    const reported = new Set<string>();
    const fields = collectEvidenceFields(
      parseTaskBody(text, input.vocabulary).items,
      new Set(['plan']),
    );
    for (const { field } of fields) {
      for (const candidate of extractEvidencePaths(field.value)) {
        if (reported.has(candidate)) continue;
        if (
          input.backlogRoots.some((backlogRoot) =>
            candidate.startsWith(`${backlogRoot}/`),
          )
        )
          continue;
        if (!input.dirtyFiles.has(candidate)) continue;
        const absolute = path.resolve(realRoot, candidate);
        if (!absolute.startsWith(`${realRoot}${path.sep}`)) continue;
        const info = await statOrNull(absolute);
        if (info === null || !info.isFile() || info.mtimeMs < cutoffMs) continue;
        reported.add(candidate);
        warnings.push({
          file,
          line: field.line,
          token: candidate,
          reason: 'edited-after-completed',
          hint: `\`${candidate}\` cited in \`${labelWithColon(input.vocabulary, 'done')}\` was modified at ${new Date(info.mtimeMs).toISOString()}, after this closed task's \`completed: ${completed}\`. Re-run checks and update evidence if the change invalidates prior proof`,
          repairable: false,
        });
      }
    }
  }
  return warnings;
}
