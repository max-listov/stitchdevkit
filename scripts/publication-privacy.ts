import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { FLEET_NODE_IDENTITY_SOURCE } from '../packages/sdk/quality/src/fleet-node-identity.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { orNullWhenAbsent } from '../packages/sdk/src/fs-presence.ts';
import {
  inspectPublicationBytes,
  UNREADABLE_BINARY_RULE,
} from './publication-privacy-bytes.ts';
import type { PublishedDependencyBytes } from './publication-upstream.ts';

type PublicationScope = 'working-tree' | 'tracked' | 'packed';

export interface PublicationPrivacyFinding {
  file: string;
  line: number;
  rule: string;
  /** Which question this finding answers; see `SCOPES`. */
  scope: PublicationScope;
}

/**
 * An exemption is granted where it applies and says why.
 *
 * A wider convention list cannot be two things at once. The tracked scope needs
 * zero false positives or it becomes a red check everyone has learned to skip,
 * while a pre-commit scan can live with noise — and one global allowance gets
 * widened until the strict reader stops being strict. Granting the exemption at
 * the occurrence keeps the reason attached to the line it excuses.
 */
interface PublicationPrivacyExemption {
  file: string;
  rule: string;
  because: string;
}

/**
 * The naming this repository writes on purpose.
 *
 * Supplied rather than compiled in, because the shapes port between
 * repositories and the exemptions do not: adopted elsewhere, this scanner
 * reported 31 findings of which one was real, the other 28 being names the
 * adopting repository writes deliberately and this one does not. A copied gate
 * whose false-positive rate is set by someone else's conventions is a gate
 * nobody keeps.
 *
 * A list of forbidden names would be worse than useless in a public repository:
 * the list is the disclosure. These are the names allowed to look private,
 * never the names known to be.
 */
interface PublicationPrivacyConventions {
  linuxHomeNames: readonly string[];
  macHomeNames: readonly string[];
  credentialPairs: readonly string[];
}

const DEFAULT_PUBLICATION_CONVENTIONS: PublicationPrivacyConventions = {
  linuxHomeNames: ['example-user', 'fixture-user', 'runner', 'build'],
  macHomeNames: ['example-user', 'fixture-user'],
  credentialPairs: ['example-user:example-password'],
};

function literal(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function homeAlternatives(names: readonly string[]): string {
  return names.map((name) => `${literal(name)}(?:\\/|\\b)`).join('|');
}

export function privateShapes(
  conventions: PublicationPrivacyConventions = DEFAULT_PUBLICATION_CONVENTIONS,
): ReadonlyArray<{ rule: string; pattern: RegExp }> {
  return [
    {
      rule: 'agent or session routing metadata',
      pattern: /^(?:responsible|target-repo):|\b(?:claude-session)\b/i,
    },
    {
      rule: 'non-synthetic macOS home path',
      pattern: new RegExp(
        `\\/Users\\/(?!${homeAlternatives(conventions.macHomeNames)})[^/\\s]+\\/`,
      ),
    },
    {
      rule: 'non-synthetic Linux home path',
      pattern: new RegExp(
        `\\/home\\/(?!${homeAlternatives(conventions.linuxHomeNames)})[^/\\s]+\\/`,
      ),
    },
    {
      rule: 'private fleet-style node identity',
      pattern: new RegExp(FLEET_NODE_IDENTITY_SOURCE),
    },
    {
      rule: 'credential embedded in a URL',
      pattern: new RegExp(
        `[a-z][a-z0-9+.-]*:\\/\\/(?!${conventions.credentialPairs.map(literal).join('|')}@)[^\\s/:@]+:[^\\s/@]+@`,
        'i',
      ),
    },
  ];
}

const PRIVATE_SHAPES = privateShapes();

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Only a parsed HTTP pathname supplies URL context; credentials and query values do not. */
function hasHomePathOutsideHttpUrl(line: string, pattern: RegExp): boolean {
  const pathnames: { start: number; end: number }[] = [];
  for (const token of line.matchAll(/https?:\/\/[^\s"'<>`]+/giu)) {
    if (hasControlCharacter(token[0]) || !URL.canParse(token[0])) continue;
    const parsed = token[0].match(/^https?:\/\/[^/?#]+(\/[^?#]*)/iu);
    const pathname = parsed?.[1];
    if (!parsed || !pathname) continue;
    const start = token.index + parsed[0].length - pathname.length;
    pathnames.push({ start, end: start + pathname.length });
  }
  if (!pathnames.length) return true;
  const occurrences = new RegExp(pattern.source, `${pattern.flags.replaceAll('g', '')}g`);
  return [...line.matchAll(occurrences)].some(
    (match) =>
      !pathnames.some(
        ({ start, end }) => match.index >= start && match.index + match[0].length <= end,
      ),
  );
}

/**
 * The shapes a text holds anywhere. Nearly every file holds none, and one search of the whole text
 * answers that; only the shapes found here are looked for line by line. `m` makes `^` and `$` stand at
 * every line, so a shape one line matches is always among them.
 */
function shapesPresent(
  contents: string,
  shapes: ReadonlyArray<{ rule: string; pattern: RegExp }>,
) {
  return shapes.filter(({ pattern }) =>
    new RegExp(pattern.source, `${pattern.flags.replace(/[gmy]/g, '')}m`).test(contents),
  );
}

export function inspectPublicationText(
  file: string,
  contents: string,
  options: {
    scope?: PublicationScope;
    shapes?: ReadonlyArray<{ rule: string; pattern: RegExp }>;
    /** Native byte strings keep the unqualified raw matcher, including adjacent symbols. */
    httpUrlPathnames?: boolean;
  } = {},
): PublicationPrivacyFinding[] {
  const scope = options.scope ?? 'working-tree';
  const findings: PublicationPrivacyFinding[] = [];
  const shapes = shapesPresent(contents, options.shapes ?? PRIVATE_SHAPES);
  if (shapes.length === 0) return findings;
  let start = 0;
  let index = 0;
  for (;;) {
    const end = contents.indexOf('\n', start);
    const line = contents.slice(start, end === -1 ? undefined : end);
    for (const shape of shapes) {
      shape.pattern.lastIndex = 0;
      if (!shape.pattern.test(line)) continue;
      if (
        options.httpUrlPathnames !== false &&
        ['non-synthetic macOS home path', 'non-synthetic Linux home path'].includes(
          shape.rule,
        ) &&
        !hasHomePathOutsideHttpUrl(line, shape.pattern)
      )
        continue;
      findings.push({ file, line: index + 1, rule: shape.rule, scope });
    }
    if (end === -1) break;
    start = end + 1;
    index++;
  }
  return findings;
}

async function filesBelow(root: string): Promise<string[]> {
  // tolerates: a surface that cannot be listed; the next line refuses with the missing-or-unreadable error.
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) throw new Error(`Publication surface is missing or unreadable: ${root}`);
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await filesBelow(target)));
    else if (entry.isFile()) files.push(target);
    else throw new Error(`Publication surface contains an unsupported entry: ${target}`);
  }
  return files;
}

/**
 * The files git actually carries, which is the only set that cannot be taken
 * back.
 *
 * The working tree answers whether a leak is about to be written and is the
 * cheapest place to catch one; the packed artifact answers whether a leak
 * ships. Neither answers whether one is already in history, and history is
 * what a commit makes permanent — for a repository whose objects are already
 * elsewhere, that is physics rather than policy.
 */
/** Read the indexed bytes; a review-tree deletion does not erase retained Git evidence. */
export async function readTrackedPublicationText(
  root: string,
  file: string,
): Promise<string> {
  const result = await runFiniteCommand({
    argv: ['git', 'show', `:${file}`],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs: 5000,
  });
  if (result.exitCode !== 0)
    throw new Error('Tracked publication blob unreadable', {
      cause: commandText(result, 'stderr', { trim: false }),
    });
  return commandText(result, 'stdout', { trim: false });
}

/**
 * The indexed text of many tracked files through one `git cat-file --batch`.
 *
 * One `git show` per file was 2231 processes for the tracked surface — ten seconds of a gate,
 * most of it process start. The batch answers in the order asked, each blob as a header with its
 * byte size and then exactly that many bytes, so the reply is cut by sizes and never by searching
 * for a delimiter the content might contain. A path the index does not hold is refused by name.
 */
/** Read raw indexed bytes of many tracked files through one `git cat-file --batch`. */
export async function readTrackedPublicationBytes(
  root: string,
  files: readonly string[],
): Promise<Map<string, Uint8Array>> {
  const blobs = new Map<string, Uint8Array>();
  if (files.length === 0) return blobs;
  const result = await runFiniteCommand({
    argv: ['git', 'cat-file', '--batch'],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 512 * 1024 * 1024 } },
    stdin: new TextEncoder().encode(files.map((file) => `:${file}\n`).join('')),
    timeoutMs: 60_000,
  });
  if (result.exitCode !== 0)
    throw new Error('Tracked publication blobs unreadable', {
      cause: commandText(result, 'stderr', { trim: false }),
    });
  const bytes = result.stdout;
  const decoder = new TextDecoder();
  let offset = 0;
  for (const file of files) {
    const end = bytes.indexOf(0x0a, offset);
    if (end < 0) throw new Error(`Tracked publication blob reply ended before: ${file}`);
    const header = decoder.decode(bytes.subarray(offset, end)).split(' ');
    if (header[1] !== 'blob' || header.length !== 3)
      throw new Error(
        `Tracked publication blob unreadable: ${file} (${header.join(' ')})`,
      );
    const size = Number(header[2]);
    const start = end + 1;
    blobs.set(file, bytes.subarray(start, start + size));
    offset = start + size + 1;
  }
  return blobs;
}

export async function readTrackedPublicationTexts(
  root: string,
  files: readonly string[],
): Promise<Map<string, string>> {
  const blobs = await readTrackedPublicationBytes(root, files);
  const decoder = new TextDecoder();
  return new Map([...blobs].map(([file, bytes]) => [file, decoder.decode(bytes)]));
}

/** The scopes Git answers: what is about to be written, and what a commit already holds. */
export type PublicationTreeScope = Exclude<PublicationScope, 'packed'>;

/**
 * The files a reader of the repository sees, as Git lists them.
 *
 * Git, not a list of roots or extensions: a source file in a language the repository did not
 * write before, or in a directory nobody added to a list, is read like every other one. The
 * working tree is every file Git does not ignore that is present on the disk; the tracked scope is
 * the index, whose bytes `readTrackedPublicationBytes` reads even where the working tree no longer
 * holds them.
 */
export async function publicationTreeFiles(
  root: string,
  scope: PublicationTreeScope,
): Promise<string[]> {
  const listed = await runFiniteCommand({
    argv: [
      'git',
      '-C',
      root,
      'ls-files',
      '-z',
      '--cached',
      ...(scope === 'working-tree' ? ['--others', '--exclude-standard'] : []),
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  if (listed.exitCode !== 0)
    throw new Error(
      `Publication surface unreadable: ${commandText(listed, 'stderr', { trim: false })}`,
    );
  const files = [
    ...new Set(
      commandText(listed, 'stdout', { trim: false })
        .split('\0')
        .filter((entry) => entry.length > 0),
    ),
  ].sort();
  if (scope === 'tracked') return files;
  const present = await Promise.all(
    files.map(async (file) => {
      const metadata = await orNullWhenAbsent(() => lstat(path.join(root, file)));
      if (metadata && !metadata.isFile())
        throw new Error(`Publication surface contains an unsupported entry: ${file}`);
      return metadata ? file : null;
    }),
  );
  return present.filter((file) => file !== null);
}

/**
 * Removes the findings an exemption excuses, and refuses an exemption that
 * excused nothing.
 *
 * An allowance that outlives the line it was written for is worse than no
 * allowance: it silently widens with every edit, and nobody learns that the
 * reason stopped applying.
 */
export function applyPublicationExemptions(
  findings: readonly PublicationPrivacyFinding[],
  exemptions: readonly PublicationPrivacyExemption[],
): PublicationPrivacyFinding[] {
  const used = new Set<number>();
  const kept = findings.filter((finding) => {
    const index = exemptions.findIndex(
      (exemption) => exemption.file === finding.file && exemption.rule === finding.rule,
    );
    if (index === -1) return true;
    used.add(index);
    return false;
  });
  const stale = exemptions.filter((_, index) => !used.has(index));
  if (stale.length > 0) {
    throw new Error(
      `Publication exemption matched nothing: ${stale
        .map(
          (exemption) => `${exemption.file} (${exemption.rule}) — ${exemption.because}`,
        )
        .join('; ')}`,
    );
  }
  return kept;
}

function textInspector(
  file: string,
  scope: PublicationScope | undefined,
  conventions: PublicationPrivacyConventions | undefined,
) {
  return (text: string, context?: 'binary') =>
    inspectPublicationText(file, text, {
      httpUrlPathnames: context !== 'binary',
      ...(scope ? { scope } : {}),
      ...(conventions ? { shapes: privateShapes(conventions) } : {}),
    });
}

/**
 * Every file under the named paths, read or refused: a file a path names is part of what ships,
 * so bytes the scanner cannot read as text or as a known binary format stop the scan.
 */
export async function inspectPublicationPaths(input: {
  root: string;
  paths: readonly string[];
  exempt?: ReadonlySet<string>;
  scope?: PublicationScope;
  conventions?: PublicationPrivacyConventions;
  exemptions?: readonly PublicationPrivacyExemption[];
  publishedDependencies?: PublishedDependencyBytes;
}): Promise<PublicationPrivacyFinding[]> {
  const selected = (
    await Promise.all(
      input.paths.map(async (relative) => {
        const target = path.join(input.root, relative);
        const metadata = await orNullWhenAbsent(() => stat(target));
        if (!metadata) {
          throw new Error(`Publication surface is missing: ${relative}`);
        }
        return metadata.isDirectory() ? await filesBelow(target) : [target];
      }),
    )
  ).flat();
  const findings: PublicationPrivacyFinding[] = [];
  for (const file of selected.sort()) {
    const relative = path.relative(input.root, file);
    if (input.exempt?.has(relative)) continue;
    const contents = await readFile(file);
    const observed = inspectPublicationBytes(
      relative,
      contents,
      textInspector(relative, input.scope, input.conventions),
      'refuse',
    );
    if (
      observed.length &&
      input.publishedDependencies &&
      (await input.publishedDependencies.matches(relative, contents))
    )
      continue;
    findings.push(...observed);
  }
  return applyPublicationExemptions(findings, input.exemptions ?? []);
}

/**
 * The repository as a reader sees it, in one of the two scopes Git answers.
 *
 * Every text file Git lists is read whatever its name, UTF-16 by its byte order mark; a file
 * holding a NUL byte in a format the byte scanner reads has its strings read
 * (`inspectPublicationBytes`), and any other is a finding by name (`UNREADABLE_BINARY_RULE`) that
 * only an exemption at the file excuses. The packed archive is not a Git tree and is read through
 * `inspectPublicationPaths`, which refuses such a file outright.
 */
export async function inspectPublicationTree(input: {
  root: string;
  scope: PublicationTreeScope;
  exempt?: ReadonlySet<string>;
  conventions?: PublicationPrivacyConventions;
  exemptions?: readonly PublicationPrivacyExemption[];
}): Promise<PublicationPrivacyFinding[]> {
  const files = (await publicationTreeFiles(input.root, input.scope)).filter(
    (file) => !input.exempt?.has(file),
  );
  const contents =
    input.scope === 'tracked'
      ? await readTrackedPublicationBytes(input.root, files)
      : new Map(
          await Promise.all(
            files.map(
              async (file): Promise<[string, Uint8Array]> => [
                file,
                await readFile(path.join(input.root, file)),
              ],
            ),
          ),
        );
  const findings: PublicationPrivacyFinding[] = [];
  for (const [file, bytes] of contents)
    findings.push(
      ...inspectPublicationBytes(
        file,
        bytes,
        textInspector(file, input.scope, input.conventions),
        (unread) => ({
          file: unread,
          line: 1,
          rule: UNREADABLE_BINARY_RULE,
          scope: input.scope,
        }),
      ),
    );
  return applyPublicationExemptions(findings, input.exemptions ?? []);
}
