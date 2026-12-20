import { describe, expect, test } from 'bun:test';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  ChangelogReadError,
  producerNotDeclared,
  ReleaseContentDeclarationSchema,
  ReleaseContentSchema,
  readChangelogSections,
  sourceNotCaptured,
} from 'stitchdevkit/release/artifacts/browser';
import { moduleSpecifiers } from '../packages/sdk/src/module-specifiers.ts';
import { packSdkArtifact } from './fixtures/pack-sdk-artifact.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const repositoryRoot = path.resolve(import.meta.dir, '..');
const sdkRoot = path.join(repositoryRoot, 'packages/sdk');
const tempRoot = temporaryRoots();

/** Every public subpath guaranteed safe for browser bundlers and Node-less runtimes. */
const BROWSER_SAFE_EXPORTS: readonly string[] = [
  './canonical-json-web',
  './primitives',
  './release-transition',
  './release/artifacts/browser',
  './release/contracts',
  './quality/backlog/browser',
  './quality/document-blocks',
  './quality/requirements',
];

/** Only pure, browser-compatible bare specifiers may enter a browser-safe import graph. */
const ALLOWED_BROWSER_BARE_SPECIFIERS = new Set(['zod', 'yaml', 'stitchkit/primitives']);

export interface BrowserGraphViolation {
  file: string;
  specifier: string;
  reason: string;
}

function classifySpecifier(specifier: string): string | null {
  if (specifier.startsWith('node:'))
    return 'node builtin is forbidden in browser-safe entry';
  if (specifier === 'bun' || specifier.startsWith('bun:'))
    return 'bun builtin is forbidden in browser-safe entry';
  if (specifier === 'oxc-parser' || specifier.startsWith('@oxc-parser/'))
    return 'native oxc-parser binding breaks browser bundlers';
  if (specifier === 'stitchkit/process' || specifier.startsWith('stitchkit/process/'))
    return 'stitchkit/process reads process.argv at module evaluation time';
  if (!ALLOWED_BROWSER_BARE_SPECIFIERS.has(specifier))
    return 'bare specifier is outside the browser-safe allowlist';
  return null;
}

async function inspectBrowserImportGraph(
  entryFile: string,
  baseRoot: string,
  options?: { includeTypeOnly?: boolean; allowedBare?: ReadonlySet<string> },
): Promise<{ visitedFiles: number; violations: BrowserGraphViolation[] }> {
  const includeTypeOnly = options?.includeTypeOnly ?? false;
  const allowedBare = options?.allowedBare;
  const seen = new Set<string>();
  const queue: string[] = [path.resolve(entryFile)];
  const violations: BrowserGraphViolation[] = [];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(file, 'utf8');
    for (const edge of moduleSpecifiers(file, source)) {
      if (!includeTypeOnly && edge.typeOnly) continue;
      const specifier = edge.value;
      if (specifier.startsWith('.')) {
        const resolved = Bun.resolveSync(specifier, path.dirname(file));
        if (resolved.endsWith('.ts') || resolved.endsWith('.js')) queue.push(resolved);
        continue;
      }
      const reason =
        allowedBare !== undefined
          ? allowedBare.has(specifier)
            ? null
            : 'bare specifier is outside the strict contract allowlist'
          : classifySpecifier(specifier);
      if (reason !== null) {
        violations.push({
          file: path.relative(baseRoot, file).replaceAll('\\', '/'),
          specifier,
          reason,
        });
      }
    }
  }
  return { visitedFiles: seen.size, violations };
}

const TRIPLE_SLASH_REFERENCE_RE =
  /^[ \t]*\/\/\/\s*<reference\b[^>]*\b(path|types)\s*=\s*["']([^"']+)["'][^>]*\/>/gm;
const DECLARE_MODULE_RE = /^[ \t]*declare\s+module\s+["']([^"']+)["']/gm;

async function resolveDeclarationTarget(
  fromFile: string,
  specifier: string,
): Promise<string | null> {
  const dir = path.dirname(fromFile);
  const candidates: string[] = [];
  if (
    specifier.endsWith('.d.ts') ||
    specifier.endsWith('.d.mts') ||
    specifier.endsWith('.d.cts')
  ) {
    candidates.push(path.resolve(dir, specifier));
  } else if (specifier.endsWith('.js')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -3)}.d.ts`));
  } else if (specifier.endsWith('.mjs')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -4)}.d.mts`));
  } else if (specifier.endsWith('.cjs')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -4)}.d.cts`));
  } else {
    candidates.push(
      path.resolve(dir, `${specifier}.d.ts`),
      path.resolve(dir, specifier, 'index.d.ts'),
    );
  }
  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) return candidate;
  }
  return null;
}

async function inspectDeclarationClosure(
  entryFile: string,
  baseRoot: string,
): Promise<{
  visitedFiles: string[];
  externals: string[];
  unresolved: Array<{ from: string; specifier: string }>;
}> {
  const seen = new Set<string>();
  const queue: string[] = [path.resolve(entryFile)];
  const externals = new Set<string>();
  const unresolved: Array<{ from: string; specifier: string }> = [];

  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(file, 'utf8');
    const relFrom = path.relative(baseRoot, file).replaceAll('\\', '/');

    for (const edge of moduleSpecifiers(file, source)) {
      if (edge.value.startsWith('.')) {
        const target = await resolveDeclarationTarget(file, edge.value);
        if (target === null) unresolved.push({ from: relFrom, specifier: edge.value });
        else queue.push(target);
      } else {
        externals.add(edge.value);
      }
    }

    for (const match of source.matchAll(TRIPLE_SLASH_REFERENCE_RE)) {
      const kind = match[1];
      const refValue = match[2];
      if (!refValue) continue;
      if (kind === 'path') {
        const target = await resolveDeclarationTarget(file, refValue);
        if (target === null) unresolved.push({ from: relFrom, specifier: refValue });
        else queue.push(target);
      } else if (kind === 'types') {
        externals.add(refValue);
      }
    }

    for (const match of source.matchAll(DECLARE_MODULE_RE)) {
      const moduleName = match[1];
      if (!moduleName) continue;
      if (moduleName.startsWith('.')) {
        const target = await resolveDeclarationTarget(file, moduleName);
        if (target === null) unresolved.push({ from: relFrom, specifier: moduleName });
        else queue.push(target);
      } else {
        externals.add(moduleName);
      }
    }
  }

  return {
    visitedFiles: [...seen]
      .map((file) => path.relative(baseRoot, file).replaceAll('\\', '/'))
      .sort(),
    externals: [...externals].sort(),
    unresolved,
  };
}

describe('browser-safe exports stay browser-safe', () => {
  test('static import graphs (including type-only imports) of all browser-safe subpaths contain no node:*, oxc-parser or stitchkit/process', async () => {
    const manifest: { exports: Record<string, string> } = JSON.parse(
      await readFile(path.join(sdkRoot, 'package.json'), 'utf8'),
    );
    const allViolations: Array<{ subpath: string } & BrowserGraphViolation> = [];
    for (const subpath of BROWSER_SAFE_EXPORTS) {
      const target = manifest.exports[subpath];
      expect(target).toBeDefined();
      if (!target) continue;
      const { visitedFiles, violations } = await inspectBrowserImportGraph(
        path.resolve(sdkRoot, target),
        repositoryRoot,
        {
          includeTypeOnly: true,
          ...(subpath === './release/contracts'
            ? { allowedBare: new Set(['zod', 'stitchkit/primitives']) }
            : {}),
        },
      );
      expect(visitedFiles).toBeGreaterThan(0);
      for (const violation of violations) allViolations.push({ subpath, ...violation });
    }
    expect(allViolations).toEqual([]);
  });

  test('positive and negative controls: forbidden transitive imports are caught while pure schemas pass', async () => {
    const root = await tempRoot('browser-graph-control-');
    await writeFile(
      path.join(root, 'pure-leaf.ts'),
      "import { z } from 'zod';\nimport { parse } from 'yaml';\nexport const ok = [z.string(), parse];\n",
    );
    await writeFile(
      path.join(root, 'pure-entry.ts'),
      "export { ok } from './pure-leaf.ts';\n",
    );
    const clean = await inspectBrowserImportGraph(path.join(root, 'pure-entry.ts'), root);
    expect(clean.visitedFiles).toBe(2);
    expect(clean.violations).toEqual([]);

    await writeFile(
      path.join(root, 'bad-node.ts'),
      "import { readFile } from 'node:fs/promises';\nexport const f = readFile;\n",
    );
    await writeFile(
      path.join(root, 'bad-oxc.ts'),
      "import { parseSync } from 'oxc-parser';\nexport const p = parseSync;\n",
    );
    await writeFile(
      path.join(root, 'bad-process.ts'),
      "import { runNativeCommand } from 'stitchkit/process';\nexport const r = runNativeCommand;\n",
    );
    await writeFile(
      path.join(root, 'contaminated-entry.ts'),
      [
        "export { f } from './bad-node.ts';",
        "export { p } from './bad-oxc.ts';",
        "export { r } from './bad-process.ts';",
      ].join('\n'),
    );
    const contaminated = await inspectBrowserImportGraph(
      path.join(root, 'contaminated-entry.ts'),
      root,
    );
    expect(contaminated.visitedFiles).toBe(4);
    expect(
      contaminated.violations
        .map(({ file, specifier }) => ({ file, specifier }))
        .sort((a, b) => a.specifier.localeCompare(b.specifier)),
    ).toEqual([
      { file: 'bad-node.ts', specifier: 'node:fs/promises' },
      { file: 'bad-oxc.ts', specifier: 'oxc-parser' },
      { file: 'bad-process.ts', specifier: 'stitchkit/process' },
    ]);
  });

  test('every browser-safe export bundles for browsers and executes without process, Bun or require', async () => {
    const root = await tempRoot('browser-bundle-all-');
    const entryFile = path.join(root, 'browser-app.ts');
    const outFile = path.join(root, 'browser-app.cjs');
    const resolveEntry = (specifier: string) =>
      JSON.stringify(fileURLToPath(import.meta.resolve(specifier)));
    await writeFile(
      entryFile,
      [
        `import { canonicalDigest } from ${resolveEntry('stitchdevkit/canonical-json-web')};`,
        `import { compareSemanticVersions, GitShaSchema, parseEpochJournal, PassportRepositoryIdentitySchema } from ${resolveEntry('stitchdevkit/primitives')};`,
        `import { describeReleaseTransition, ReleaseTransitionSchema } from ${resolveEntry('stitchdevkit/release-transition')};`,
        `import { assertReleaseContentIdentity, assertReleaseContentNotes, ChangelogIssueSchema, ChangelogReadError, ChangelogSectionSchema, readChangelogSections, ReleaseContentDeclarationSchema, ReleaseContentSchema, ReleaseTaskSchema, ReleaseTasksSchema, ReleaseUnitContentSchema, rewriteChangelogRelativeLinks, validatePublicChangelogSection } from ${resolveEntry('stitchdevkit/release/artifacts/browser')};`,
        `import { NodeReleaseObservationPageSchema, NodeTargetsReadResultSchema, PublicationCursorSchema, PublicationRunsPageSchema, verifyNodeSourceEvidence, verifyReleaseReceiptEvidence, verifyReleaseReceiptEvidenceWeb } from ${resolveEntry('stitchdevkit/release/contracts')};`,
        `import { documentVocabulary, inspectTaskRelationGraph, PARTICIPANT_ROLES, ParticipantModelSchema, PassportCatalogSchema, PassportSchema, readTaskRelations, readTaskWaitingOn, RelationGraphIssueSchema, relationDocumentId, RESEARCH_HEADER_FIELDS, ResearchKindSchema, ResearchStatusSchema, ResearchTakeSchema, sessionNameOf, TASK_WAITING_ON_CONFORMANCE, TaskFootprintPathSchema, TaskFootprintSchema, TaskRelationIssueSchema, TaskRelationSchema } from ${resolveEntry('stitchdevkit/quality/backlog/browser')};`,
        `import { CalloutSchema, checkDocumentBlocks, DOCUMENT_BLOCK_SCHEMAS, exportDocumentBlockJsonSchemas, isBaseBlock, offerFreshness, readDocumentBlock, readRecords } from ${resolveEntry('stitchdevkit/quality/document-blocks')};`,
        `import { readReleaseRequirements, RELEASE_REQUIREMENTS_CONFORMANCE, ReleaseRequirementSchema } from ${resolveEntry('stitchdevkit/quality/requirements')};`,
        '',
        'export function verifyInBrowser() {',
        "  const changelog = readChangelogSections('## 1.0.0 — 2026-11-28\\n\\n- Initial release\\n');",
        "  const publicCheck = validatePublicChangelogSection({ markdown: '# Changelog\\n\\n## 1.0.0 — 2026-11-28\\n\\nInitial public release summary.\\n\\n### Added\\n\\n- Add [guide](./GUIDE.md).\\n', version: '1.0.0' });",
        "  const rewritten = rewriteChangelogRelativeLinks('See [guide](./GUIDE.md).', { repository: 'example/app', ref: 'v1.0.0' });",
        "  const pubOversized = PublicationRunsPageSchema.parse({ status: 'oversized', schema: 'publication-runs/v2', maxBytes: 128, observedBytes: 256, cursor: null });",
        "  const cursorOk = PublicationCursorSchema.safeParse('v1-00000000000000000001').success;",
        "  const passport = PassportCatalogSchema.parse({ schemaVersion: 1, identity: { repositoryId: 'example/app', project: 'acme-app', productName: 'Acme App', policy: 'public-source' }, presentation: { version: 1, shortName: 'App' } });",
        "  const relations = readTaskRelations('related:\\n  - 2026-11-28-sample.md\\n');",
        "  const graph = inspectTaskRelationGraph({ documents: [{ repository: 'example/app', file: 'docs/backlog/planned/2026-11-28-a.md', kind: 'task', relations: relations.entries }], completeRepositories: ['example/app'] });",
        "  const docId = relationDocumentId({ repository: 'example/app', file: 'docs/backlog/planned/2026-11-28-a.md' });",
        "  const footprint = TaskFootprintSchema.parse({ paths: ['packages/shared/src/index.ts'], ignoredFiles: 'exclude-git-ignored' });",
        "  const reqCase = RELEASE_REQUIREMENTS_CONFORMANCE.find((item) => item.expected.status === 'valid');",
        '  const waitCase = TASK_WAITING_ON_CONFORMANCE.find((item) => item.expected.accepted.length > 0);',
        '  const requirements = readReleaseRequirements(reqCase.frontmatter);',
        '  const waiting = readTaskWaitingOn(waitCase.frontmatter);',
        "  const epoch = parseEpochJournal('# invalid', '2026-11-28-prod.md', documentVocabulary('en'));",
        '  const docBlockOk = readDocumentBlock(\'base-callout\', \'{"body":"ok"}\').ok;',
        '  const docBlockChecks = checkDocumentBlocks(\'```base-callout\\n{"body":"ok"}\\n```\\n\').length;',
        '  const docBlockRecords = readRecords(\'acme-claims\', \'[{"id":"a"}]\')?.length ?? 0;',
        '  const docBlockSchemas = Object.keys(exportDocumentBlockJsonSchemas()).length;',
        '  return {',
        '    changelogVersions: changelog.map((section) => section.version),',
        '    publicChangelogOk: publicCheck.ok,',
        "    rewrittenHasBlob: rewritten.includes('https://github.com/example/app/blob/v1.0.0/GUIDE.md'),",
        '    pubOversizedStatus: pubOversized.status,',
        '    cursorOk,',
        '    passportRepo: passport.identity.repositoryId,',
        '    passportShortName: passport.presentation?.shortName,',
        '    rolesCount: PARTICIPANT_ROLES.length,',
        "    sessionName: sessionNameOf('node-a:worker'),",
        '    relationsCount: relations.entries.length,',
        '    relationsIssues: relations.issues.length,',
        '    docId,',
        '    graphIssues: graph.issues.length,',
        '    footprintCount: footprint.paths.length,',
        '    researchFields: RESEARCH_HEADER_FIELDS.length,',
        "    requirementsMatched: requirements.status === 'valid' && requirements.requirements.length > 0,",
        '    waitingMatched: waiting.status === waitCase.expected.status && waiting.accepted.length > 0,',
        '    epochProblems: epoch.problems.length,',
        '    docBlockOk,',
        '    docBlockChecks,',
        '    docBlockRecords,',
        '    docBlockSchemas,',
        "    semverOrder: compareSemanticVersions('1.0.0', '2.0.0'),",
        '    schemasLoaded: [',
        '      typeof canonicalDigest,',
        '      typeof GitShaSchema.safeParse,',
        '      typeof PassportRepositoryIdentitySchema.safeParse,',
        '      typeof ReleaseTransitionSchema.safeParse,',
        '      typeof describeReleaseTransition,',
        '      typeof ReleaseContentSchema.safeParse,',
        '      typeof ReleaseUnitContentSchema.safeParse,',
        '      typeof ReleaseContentDeclarationSchema.safeParse,',
        '      typeof assertReleaseContentIdentity,',
        '      typeof assertReleaseContentNotes,',
        '      typeof ReleaseTasksSchema.safeParse,',
        '      typeof ReleaseTaskSchema.safeParse,',
        '      typeof ChangelogSectionSchema.safeParse,',
        '      typeof ChangelogIssueSchema.safeParse,',
        '      typeof ChangelogReadError,',
        '      typeof ParticipantModelSchema.safeParse,',
        '      typeof PassportSchema.safeParse,',
        '      typeof TaskRelationSchema.safeParse,',
        '      typeof TaskRelationIssueSchema.safeParse,',
        '      typeof RelationGraphIssueSchema.safeParse,',
        '      typeof TaskFootprintPathSchema.safeParse,',
        '      typeof ResearchKindSchema.safeParse,',
        '      typeof ResearchStatusSchema.safeParse,',
        '      typeof ResearchTakeSchema.safeParse,',
        '      typeof ReleaseRequirementSchema.safeParse,',
        '      typeof NodeReleaseObservationPageSchema.safeParse,',
        '      typeof NodeTargetsReadResultSchema.safeParse,',
        '      typeof verifyNodeSourceEvidence,',
        '      typeof verifyReleaseReceiptEvidence,',
        '      typeof verifyReleaseReceiptEvidenceWeb,',
        '      typeof CalloutSchema.safeParse,',
        '      typeof isBaseBlock,',
        '      typeof offerFreshness,',
        '      typeof DOCUMENT_BLOCK_SCHEMAS,',
        '    ].every((kind) => kind === "function" || kind === "object"),',
        '  };',
        '}',
      ].join('\n'),
    );

    await requireProcess(
      [
        'bun',
        'build',
        entryFile,
        '--target=browser',
        '--format=cjs',
        '--outfile',
        outFile,
      ],
      repositoryRoot,
    );

    const bundle = await readFile(outFile, 'utf8');
    expect(bundle).not.toMatch(
      /(?:require\(|from\s*)["'](?:node:|bun(?:["':])|oxc-parser|@oxc-parser\/)/,
    );
    expect(bundle).not.toContain('--stitchkit-owner-loss-guard-v1');

    const exported: Record<string, unknown> = {};
    const context = createContext({
      exports: exported,
      module: { exports: exported },
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      crypto: globalThis.crypto,
    });
    expect(
      runInContext('[typeof Bun, typeof process, typeof require].join(",")', context),
    ).toBe('undefined,undefined,undefined');

    runInContext(bundle, context, { timeout: 5000 });
    const rawResult: unknown = runInContext(
      'JSON.stringify(module.exports.verifyInBrowser())',
      context,
      { timeout: 5000 },
    );
    expect(typeof rawResult).toBe('string');
    expect(JSON.parse(String(rawResult))).toEqual({
      changelogVersions: ['1.0.0'],
      publicChangelogOk: true,
      rewrittenHasBlob: true,
      pubOversizedStatus: 'oversized',
      cursorOk: true,
      passportRepo: 'example/app',
      passportShortName: 'App',
      rolesCount: 6,
      sessionName: 'worker',
      relationsCount: 1,
      relationsIssues: 0,
      docId: 'example/app:docs/backlog/planned/2026-11-28-a.md',
      graphIssues: 1,
      footprintCount: 1,
      researchFields: 19,
      requirementsMatched: true,
      waitingMatched: true,
      epochProblems: 1,
      docBlockOk: true,
      docBlockChecks: 0,
      docBlockRecords: 1,
      docBlockSchemas: 8,
      semverOrder: -1,
      schemasLoaded: true,
    });
  });

  test('release/artifacts/browser exports parse changelogs and expose content contracts directly', () => {
    const sections = readChangelogSections(
      '## 1.0.0 — 2026-11-28\n\n- Initial release\n',
    );
    expect(sections.map((section) => section.version)).toEqual(['1.0.0']);
    expect(() =>
      readChangelogSections(
        '## 1.0.0 — 2026-11-28\n\n- A\n\n## 1.0.0 — 2026-11-28\n\n- B\n',
      ),
    ).toThrow(ChangelogReadError);
    expect(typeof ReleaseContentSchema.safeParse).toBe('function');
    expect(typeof ReleaseContentDeclarationSchema.safeParse).toBe('function');
    expect(typeof assertReleaseContentIdentity).toBe('function');
    expect(typeof assertReleaseContentNotes).toBe('function');
    expect(producerNotDeclared()).toEqual({
      status: 'unavailable',
      reason: 'producer-not-declared',
    });
    expect(sourceNotCaptured()).toEqual({
      status: 'unavailable',
      reason: 'source-not-captured',
    });
  });

  test('packed .d.ts closures of all browser-safe subpaths stay browser-safe (release/contracts solely zod) with negative control on observation.d.ts', async () => {
    const root = await tempRoot('release-contracts-dts-');
    const outputRoot = path.join(root, 'artifact');
    const extracted = path.join(root, 'extracted');
    await Promise.all([
      mkdir(outputRoot, { recursive: true }),
      mkdir(extracted, { recursive: true }),
    ]);
    const { archivePath } = await packSdkArtifact(sdkRoot, outputRoot);
    await requireProcess(['tar', '-xzf', archivePath, '-C', extracted], repositoryRoot);

    const packageDir = path.join(extracted, 'package');
    const packedManifest: {
      exports: Record<string, string | { types?: string; default?: string }>;
    } = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));

    for (const subpath of BROWSER_SAFE_EXPORTS) {
      const entryExport = packedManifest.exports[subpath];
      expect(typeof entryExport).toBe('object');
      const typesEntry =
        typeof entryExport === 'object' && entryExport !== null
          ? entryExport.types
          : undefined;
      expect(typesEntry).toBeDefined();
      if (!typesEntry) continue;
      const closure = await inspectDeclarationClosure(
        path.resolve(packageDir, typesEntry),
        packageDir,
      );
      expect(closure.unresolved).toEqual([]);
      expect(closure.visitedFiles.length).toBeGreaterThan(0);
      if (subpath === './release/contracts') {
        expect(typesEntry).toBe('./types/release/src/release-contracts.d.ts');
        expect(
          closure.visitedFiles.some(
            (file) =>
              file.endsWith('/project.d.ts') ||
              file.endsWith('/build-resource-policy.d.ts'),
          ),
        ).toBe(false);
        expect(closure.externals).toEqual(['zod']);
      } else {
        expect(
          closure.externals.filter((spec) => !ALLOWED_BROWSER_BARE_SPECIFIERS.has(spec)),
        ).toEqual([]);
      }
    }

    const mutatedRoot = path.join(root, 'mutated');
    await cp(path.join(packageDir, 'types'), path.join(mutatedRoot, 'types'), {
      recursive: true,
    });
    const observationDts = path.join(
      mutatedRoot,
      'types/release/src/contract/observation.d.ts',
    );
    const originalObservationDts = await readFile(observationDts, 'utf8');
    await writeFile(
      observationDts,
      [
        "import type { ReleaseProject } from './project.js';",
        originalObservationDts,
        'export declare function releaseDecisionProject(project: ReleaseProject): ReleaseProject;',
      ].join('\n'),
    );

    const leaked = await inspectDeclarationClosure(
      path.join(mutatedRoot, 'types/release/src/release-contracts.d.ts'),
      mutatedRoot,
    );
    expect(leaked.unresolved).toEqual([]);
    expect(leaked.visitedFiles).toContain('types/release/src/contract/project.d.ts');
    expect(leaked.externals).toContain('node:fs');
    expect(leaked.externals).toContain('@stitchwire/client');
    expect(
      leaked.externals.some(
        (spec) => spec.startsWith('stitchkit/') && spec !== 'stitchkit/primitives',
      ),
    ).toBe(true);
  }, 120_000);
});
