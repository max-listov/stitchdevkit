import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import { gitQuery } from './git-query.ts';
import { decodeNullSeparated, readTextIfNotBinary } from './repository-text.ts';
import { isProductSource, type SemanticFinding } from './semantic-policy.ts';
import {
  COMPILE_ADVICE,
  COMPILES_IN_MARKER,
  mayCompileIn,
} from './semantic-program-compile.ts';
import { compilesProgram, placeOfShell } from './shell-program-compile.ts';
import { inSkippedDirectory } from './source-folders.ts';

const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;
const SHELL_FILE = /\.(?:sh|bash|zsh)$/;
const REASON = new RegExp(`(?:^|\\s)#\\s*${COMPILES_IN_MARKER}\\s*:\\s*\\S`);
const ManifestSchema = z.object({ scripts: z.record(z.string(), z.string()) });

type Hit = Pick<SemanticFinding, 'line' | 'snippet' | 'detail'>;

/** The scripts of a `package.json` run in its folder, so there the command itself has to leave it. */
function manifestScriptCompiles(text: string, isShipped: boolean): Hit[] {
  const manifest = ManifestSchema.safeParse(parseJsonOrNull(text));
  if (!manifest.success) return [];
  const lines = text.split('\n');
  return Object.entries(manifest.data.scripts)
    .filter(
      ([, command]) =>
        compilesProgram(command) && !mayCompileIn(placeOfShell(command), isShipped),
    )
    .map(([name, command]) => ({
      line:
        lines.findIndex((line) =>
          line.trimStart().startsWith(`${JSON.stringify(name)}:`),
        ) + 1 || 1,
      snippet: `${name}: ${command}`,
      detail: `${COMPILE_ADVICE} in a script of its own.`,
    }));
}

/** The commands of a shell script that compile a program before it went to a folder of build output. */
function shellScriptCompiles(text: string, isShipped: boolean): Hit[] {
  const lines = text.split('\n');
  const hits: Hit[] = [];
  const said = (line: string) => (/^\s*#/.test(line) ? '' : line);
  for (let index = 0; index < lines.length; index += 1) {
    let end = index;
    while (lines[end]?.endsWith('\\') && end + 1 < lines.length) end += 1;
    const command = lines
      .slice(index, end + 1)
      .map(said)
      .join('\n');
    const before = lines.slice(0, index).map(said).join('\n');
    const explained = lines
      .slice(Math.max(0, index - 1), end + 1)
      .some((line) => REASON.test(line));
    if (
      compilesProgram(command) &&
      !explained &&
      !mayCompileIn(placeOfShell(`${before}\n${command}`), isShipped)
    )
      hits.push({
        line: index + 1,
        snippet: command.replace(/\s+/g, ' ').trim(),
        detail: `${COMPILE_ADVICE}, \`cd\` to a folder in node_modules/.cache first, or say where it runs with # ${COMPILES_IN_MARKER}: <reason>.`,
      });
    index = end;
  }
  return hits;
}

/**
 * Programs compiled in place by the scripts of a repository, which the scan of its sources does not
 * read: `scripts` of every `package.json`, and shell files. A tree without Git is not listed.
 */
export async function findProgramBuildScripts(root: string): Promise<SemanticFinding[]> {
  const listed = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LIST_MAX_BYTES,
  );
  if (listed === null) return [];
  const findings: SemanticFinding[] = [];
  for (const file of [...new Set(decodeNullSeparated(listed))].sort()) {
    const isManifest = path.posix.basename(file) === 'package.json';
    if ((!isManifest && !SHELL_FILE.test(file)) || inSkippedDirectory(file)) continue;
    const absolute = path.join(root, file);
    /* A link leads to a file that is listed itself, and a deleted one holds nothing. */
    if (!(await lstatOrNull(absolute))?.isFile()) continue;
    const text = await readTextIfNotBinary(absolute);
    if (text === null) continue;
    const read = isManifest ? manifestScriptCompiles : shellScriptCompiles;
    const hits = read(text, isProductSource(file));
    for (const hit of hits)
      findings.push({
        rule: 'program-compiled-in-place',
        severity: 'error',
        file: absolute,
        ...hit,
      });
  }
  return findings;
}
