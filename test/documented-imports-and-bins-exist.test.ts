import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit/fs';
import { exposedNames } from './fixtures/public-names.ts';
import { requireProcess } from './fixtures/run-process.ts';
import {
  lineAt,
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  packageEntries,
  readFiles,
  repositoryRoot,
  typescriptFilesUnder,
} from './fixtures/source-syntax.ts';

/*
 * Active documentation and runnable examples are read directly by consumers and coding agents.
 * A subpath that was consolidated away, a named symbol that moved, or an internal package
 * entrypoint presented as a linked `node_modules/.bin` command breaks the first copy-paste
 * attempt. This test verifies every documented `stitchdevkit/...` import specifier, every named
 * imported symbol, and every documented DevKit CLI command against `packages/sdk/package.json`
 * and the real exported symbols of each module.
 */

interface PublicSurface {
  readonly exportSpecifiers: ReadonlySet<string>;
  readonly symbolsBySubpath: ReadonlyMap<string, ReadonlySet<string> | null>;
  readonly gritPlugins: ReadonlySet<string>;
  readonly bins: ReadonlySet<string>;
}

const EXCLUDED_HISTORY_FILES = new Set([
  'packages/sdk/CHANGELOG.md',
  'packages/sdk/CONSUMER_BREAKING_CHANGES.md',
]);

const INTERNAL_NON_BIN_COMMANDS = new Set([
  'stitchdevkit-suite',
  'stitchdevkit-origin',
  'devkit-workload-run',
  'devkit-workload-guard',
]);

const CONCEPTUAL_FAMILY_SHORTHANDS = new Set([
  'stitchdevkit/quality/*',
  'stitchdevkit/release/*',
]);

function isHistoricalParagraphStart(line: string): boolean {
  return /^(?:>\s*)?(?:\*\()?Historical note:/iu.test(line.trim());
}

function isUrlOrPathContext(line: string, matchIndex: number): boolean {
  const before = line.slice(0, matchIndex);
  return (
    before.endsWith('github.com/max-listov/') ||
    before.endsWith('githubusercontent.com/max-listov/') ||
    before.endsWith('stitchdevkit/') ||
    before.endsWith('packages/')
  );
}

function isValidSubpath(specifier: string, surface: PublicSurface): boolean {
  if (surface.exportSpecifiers.has(specifier)) return true;
  if (specifier.startsWith('stitchdevkit/quality/plugins/')) {
    const raw = specifier.slice('stitchdevkit/quality/plugins/'.length);
    const pluginName = raw.replace(/\.grit$/u, '');
    return surface.gritPlugins.has(pluginName);
  }
  return false;
}

function parseNamedImports(clause: string): string[] {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => part.replace(/^type\s+/u, ''))
    .map((part) => part.split(/\s+as\s+/u)[0]?.trim() ?? '')
    .filter((name) => name.length > 0);
}

/** Inspect one document or example for broken subpaths, missing imported symbols, and non-bin CLI commands. */
export function inspectDocumentedSurface(
  file: string,
  text: string,
  surface: PublicSurface,
): string[] {
  const findings: string[] = [];

  const importPattern =
    /\bimport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](stitchdevkit(?:\/[^'"]+)?)['"]/gu;
  for (const match of text.matchAll(importPattern)) {
    const clause = match[1] ?? '';
    const specifier = match[2] ?? '';
    const line = lineAt(text, match.index ?? 0);
    if (!isValidSubpath(specifier, surface)) {
      findings.push(`${file}:${line}: unknown import subpath "${specifier}"`);
      continue;
    }
    const exported = surface.symbolsBySubpath.get(specifier);
    if (!exported) continue;
    for (const symbol of parseNamedImports(clause)) {
      if (!exported.has(symbol)) {
        findings.push(
          `${file}:${line}: symbol "${symbol}" is not exported by "${specifier}"`,
        );
      }
    }
  }

  const lines = text.split('\n');
  let inHistoricalParagraph = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const lineNumber = index + 1;

    if (line.trim() === '') {
      inHistoricalParagraph = false;
    } else if (isHistoricalParagraphStart(line)) {
      inHistoricalParagraph = true;
    }

    if (!inHistoricalParagraph) {
      for (const match of line.matchAll(
        /(?<![/\w.-])stitchdevkit(?:\/[A-Za-z0-9_.*-]+)+/gu,
      )) {
        const raw = match[0] ?? '';
        const specifier = raw.replace(/[.,;:!?)\]]+$/u, '');
        if (CONCEPTUAL_FAMILY_SHORTHANDS.has(specifier)) continue;
        if (isUrlOrPathContext(line, match.index ?? 0)) continue;
        if (!isValidSubpath(specifier, surface)) {
          findings.push(`${file}:${lineNumber}: unknown subpath "${specifier}"`);
        }
      }
    }

    for (const match of line.matchAll(
      /node_modules\/\.bin\/((?:stitch)?devkit-[a-z0-9-]+)/gu,
    )) {
      const command = match[1] ?? '';
      if (!surface.bins.has(command)) {
        findings.push(
          `${file}:${lineNumber}: non-bin CLI command "node_modules/.bin/${command}"`,
        );
      }
    }

    for (const match of line.matchAll(
      /(?<![/\w.-])((?:stitch)?devkit-[a-z0-9-]+)(?![/\w.-])/gu,
    )) {
      const command = match[1] ?? '';
      if (INTERNAL_NON_BIN_COMMANDS.has(command) && !surface.bins.has(command)) {
        findings.push(`${file}:${lineNumber}: non-bin CLI command "${command}"`);
      }
    }
  }

  return findings;
}

async function loadPublicSurface(): Promise<PublicSurface> {
  const entries = await packageEntries();
  const sources = await readFiles(
    (await Promise.all(PACKAGE_SOURCE_DIRECTORIES.map(typescriptFilesUnder)))
      .flat()
      .filter((file) => !NOT_PRODUCTION.test(file)),
  );

  const exportSpecifiers = new Set<string>();
  const symbolsBySubpath = new Map<string, ReadonlySet<string> | null>();

  for (const [key, target] of entries.exports) {
    const specifier = key === '.' ? 'stitchdevkit' : `stitchdevkit/${key.slice(2)}`;
    exportSpecifiers.add(specifier);
    if (target.endsWith('.ts')) {
      symbolsBySubpath.set(specifier, new Set(exposedNames(target, sources)));
    } else {
      symbolsBySubpath.set(specifier, null);
    }
  }

  const gritPlugins = new Set(
    (await readdir(path.join(repositoryRoot, 'packages/sdk/quality/plugins')))
      .filter((name) => name.endsWith('.grit'))
      .map((name) => name.slice(0, -'.grit'.length)),
  );

  return {
    exportSpecifiers,
    symbolsBySubpath,
    gritPlugins,
    bins: new Set(entries.bin.keys()),
  };
}

async function gitTreeFiles(): Promise<string[]> {
  const stdout = await requireProcess(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard'],
    repositoryRoot,
  );
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const surface = await loadPublicSurface();

describe('documented stitchdevkit imports, symbols and CLI commands exist', () => {
  test('every active document and example imports only real subpaths, real symbols and real bin commands', async () => {
    const tracked = await gitTreeFiles();
    const targets = tracked.filter(
      (file) =>
        !EXCLUDED_HISTORY_FILES.has(file) &&
        (file.endsWith('.md') || (file.startsWith('examples/') && file.endsWith('.ts'))),
    );

    expect(targets).toContain('README.md');
    expect(targets).toContain('packages/sdk/README.md');
    expect(targets).toContain('packages/sdk/quality/README.md');
    expect(targets).toContain('packages/sdk/release/README.md');
    expect(targets).toContain('docs/architecture/backlog-contract.md');
    expect(targets).toContain('docs/architecture/release-cards.md');
    expect(targets).toContain('examples/quality-check.ts');

    const findings: string[] = [];
    for (const file of targets) {
      // tolerates: a tracked file deleted from the working tree (ENOENT only) is no document the tree holds.
      const bytes = await readFile(path.join(repositoryRoot, file)).catch(
        (error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        },
      );
      if (bytes === null || bytes.includes(0)) continue;
      findings.push(...inspectDocumentedSurface(file, bytes.toString('utf8'), surface));
    }

    expect(findings).toEqual([]);
  });

  test('negative control: substituting a removed subpath fails with the page path and import name', () => {
    const samplePage = 'packages/sdk/quality/README.md';
    const brokenDoc = [
      '```ts',
      "import { readTaskWaitingOn } from 'stitchdevkit/quality/task-waiting-on';",
      '```',
    ].join('\n');

    const findings = inspectDocumentedSurface(samplePage, brokenDoc, surface);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((item) => item.includes(samplePage))).toBe(true);
    expect(
      findings.some((item) => item.includes('stitchdevkit/quality/task-waiting-on')),
    ).toBe(true);
  });

  test('negative control: importing an unexported symbol from a real subpath fails naming page, symbol and subpath', () => {
    const samplePage = 'docs/architecture/example.md';
    const brokenDoc = [
      '```ts',
      "import { doesNotExistInBacklog } from 'stitchdevkit/quality/backlog';",
      '```',
    ].join('\n');

    const findings = inspectDocumentedSurface(samplePage, brokenDoc, surface);
    expect(findings).toEqual([
      'docs/architecture/example.md:2: symbol "doesNotExistInBacklog" is not exported by "stitchdevkit/quality/backlog"',
    ]);
  });

  test('negative control: documenting non-bin internal entrypoints as CLI commands fails with page and command name', () => {
    const samplePage = 'packages/sdk/README.md';
    const brokenDoc = [
      '- `stitchdevkit-suite verify <manifest>` verifies the suite.',
      '- `stitchdevkit-origin read` reads the origin.',
      '- Installed bin: `node_modules/.bin/stitchdevkit-suite`.',
    ].join('\n');

    const findings = inspectDocumentedSurface(samplePage, brokenDoc, surface);
    expect(findings).toEqual([
      'packages/sdk/README.md:1: non-bin CLI command "stitchdevkit-suite"',
      'packages/sdk/README.md:2: non-bin CLI command "stitchdevkit-origin"',
      'packages/sdk/README.md:3: non-bin CLI command "node_modules/.bin/stitchdevkit-suite"',
    ]);
  });

  test('positive control: valid imports, GritQL plugins, real bins and marked historical notes pass', () => {
    const validDoc = [
      '```ts',
      "import { readTaskWaitingOn } from 'stitchdevkit/quality/backlog/browser';",
      "import { evaluateQuality } from 'stitchdevkit/quality';",
      '```',
      'Plugin: `"stitchdevkit/quality/plugins/no-type-assertions"`',
      'Bin: `node_modules/.bin/devkit` and `devkit quality check`.',
      '*(Historical note: the former `stitchdevkit/quality/passport-offer` subpath was removed.)*',
    ].join('\n');

    expect(
      inspectDocumentedSurface('docs/architecture/ok.md', validDoc, surface),
    ).toEqual([]);
  });
});
