import { describe, expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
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
  './release/ci-run',
  './product',
  './evidence',
  './document-media',
  './project/browser',
  './quality/backlog/browser',
  './quality/document-blocks',
  './quality/requirements',
  './quality/work-file',
];

/** Only pure, browser-compatible bare specifiers may enter a browser-safe import graph. */
const ALLOWED_BROWSER_BARE_SPECIFIERS = new Set([
  'zod',
  'yaml',
  'stitchkit/primitives',
  'stitchkit/fields',
]);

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
): Promise<{
  visitedFiles: number;
  visitedPaths: string[];
  violations: BrowserGraphViolation[];
}> {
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
  return {
    visitedFiles: seen.size,
    visitedPaths: [...seen]
      .map((file) => path.relative(baseRoot, file).replaceAll('\\', '/'))
      .sort(),
    violations,
  };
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
        `import { CI_RUN_ACTIVE_CACHE_TTL_MS, CI_RUN_COMPLETED_CACHE_TTL_MS, CiRunSummarySchema, NodeCiRunSnapshotSchema, NodeReleaseObservationPageSchema, NodeTargetsReadResultSchema, PublicationCursorSchema, PublicationRunsPageSchema, verifyNodeSourceEvidence, verifyReleaseReceiptEvidence, verifyReleaseReceiptEvidenceWeb } from ${resolveEntry('stitchdevkit/release/contracts')};`,
        `import { documentVocabulary, inspectTaskRelationGraph, PARTICIPANT_ROLES, ParticipantModelSchema, PassportCatalogSchema, PassportSchema, readTaskRelations, readTaskWaitingOn, RelationGraphIssueSchema, relationDocumentId, RESEARCH_HEADER_FIELDS, ResearchKindSchema, ResearchStatusSchema, ResearchTakeSchema, sessionNameOf, TASK_WAITING_ON_CONFORMANCE, TaskFootprintPathSchema, TaskFootprintSchema, TaskRelationIssueSchema, TaskRelationSchema } from ${resolveEntry('stitchdevkit/quality/backlog/browser')};`,
        `import { CalloutSchema, checkDocumentBlocks, DOCUMENT_BLOCK_SCHEMAS, exportDocumentBlockJsonSchemas, offerFreshness, readDocumentBlock, readRecords } from ${resolveEntry('stitchdevkit/quality/document-blocks')};`,
        `import { EVIDENCE_VERSION, EvidenceManifestSchema, evidenceDirOf, evidenceManifestProblems, evidenceProves, evidenceShape, mediaBytesMatch } from ${resolveEntry('stitchdevkit/evidence')};`,
        `import { DOCUMENT_ASSETS_DIR, DocumentMediaQuerySchema, documentMediaMentions, documentMediaMoments, documentMediaState, resolveDocumentMedia } from ${resolveEntry('stitchdevkit/document-media')};`,
        `import { ProjectDescriptionSchema } from ${resolveEntry('stitchdevkit/project/browser')};`,
        `import { readReleaseRequirements, RELEASE_REQUIREMENTS_CONFORMANCE, ReleaseRequirementSchema } from ${resolveEntry('stitchdevkit/quality/requirements')};`,
        '',
        'export function verifyInBrowser() {',
        "  const changelog = readChangelogSections('## 1.0.0 — 2026-11-28\\n\\n- Initial release\\n');",
        "  const publicCheck = validatePublicChangelogSection({ markdown: '# Changelog\\n\\n## 1.0.0 — 2026-11-28\\n\\nInitial public release summary.\\n\\n### Added\\n\\n- Add [guide](./GUIDE.md).\\n', version: '1.0.0' });",
        "  const rewritten = rewriteChangelogRelativeLinks('See [guide](./GUIDE.md).', { repository: 'example/app', ref: 'v1.0.0' });",
        "  const pubOversized = PublicationRunsPageSchema.parse({ status: 'oversized', schema: 'publication-runs/v2', maxBytes: 128, observedBytes: 256, cursor: null });",
        "  const ciRunAdditive = NodeCiRunSnapshotSchema.parse({ status: 'ok', observedAt: '2026-12-27T12:00:00.000Z', source: 'cache', futureEnvelopeField: true, run: { runId: 52099177296, repository: 'example/app', workflow: 'CI', branch: 'main', sha: '1234567890abcdef1234567890abcdef12345678', status: 'completed', conclusion: 'success', doneJobs: 2, totalJobs: 2, currentOrFailedJob: null, startedAt: '2026-12-27T11:50:00.000Z', updatedAt: '2026-12-27T11:53:45.000Z', durationMs: 225000, url: 'https://github.com/example/app/actions/runs/52099177296', futureRunField: 'ignored' } });",
        "  const cursorOk = PublicationCursorSchema.safeParse('v1-00000000000000000001').success;",
        "  const passport = PassportCatalogSchema.parse({ schemaVersion: 1, identity: { repositoryId: 'example/app', project: 'acme-app', productName: 'Acme App', policy: 'public-source' }, presentation: { version: 1, shortName: 'App' } });",
        "  const described = ProjectDescriptionSchema.parse({ project: 'acme-app', repository: 'example/app', checkouts: [{ dir: '/srv/app', repository: 'example/app', role: 'source', current: true }], presentation: { icon: 'lucide:rocket', shortName: null, asset: null } });",
        "  const relations = readTaskRelations('related:\\n  - 2026-11-28-sample.md\\n');",
        "  const graph = inspectTaskRelationGraph({ documents: [{ repository: 'example/app', file: 'docs/backlog/planned/2026-11-28-a.md', kind: 'task', relations: relations.entries }], completeRepositories: ['example/app'] });",
        "  const docId = relationDocumentId({ repository: 'example/app', file: 'docs/backlog/planned/2026-11-28-a.md' });",
        "  const footprint = TaskFootprintSchema.parse({ paths: ['packages/shared/src/index.ts'], ignoredFiles: 'exclude-git-ignored' });",
        "  const reqCase = RELEASE_REQUIREMENTS_CONFORMANCE.find((item) => item.expected.status === 'valid');",
        '  const waitCase = TASK_WAITING_ON_CONFORMANCE.find((item) => item.expected.accepted.length > 0);',
        '  const requirements = readReleaseRequirements(reqCase.frontmatter);',
        '  const waiting = readTaskWaitingOn(waitCase.frontmatter);',
        "  const epoch = parseEpochJournal('# invalid', '2026-11-28-prod.md', documentVocabulary('en'));",
        '  const docBlockOk = readDocumentBlock(\'callout\', \'{"body":"ok"}\').ok;',
        '  const docBlockRetiredRefused = !readDocumentBlock(\'base-callout\', \'{"body":"ok"}\').ok;',
        '  const docBlockChecks = checkDocumentBlocks(\'```callout\\n{"body":"ok"}\\n```\\n\').length;',
        '  const docBlockRecords = readRecords(\'acme-claims\', \'[{"id":"a"}]\')?.length ?? 0;',
        '  const docBlockSchemas = Object.keys(exportDocumentBlockJsonSchemas()).length;',
        "  const evidenceDir = evidenceDirOf('docs/backlog/done/2026-12-27-demo.md');",
        "  const evidenceOk = evidenceManifestProblems({ version: EVIDENCE_VERSION, task: 'docs/backlog/done/2026-12-27-demo.md', rounds: [{ id: 'r1', capturedAt: '2026-12-27 10:00 +00:00', items: [{ id: 'i1', name: 'Proof', proves: ['works'], shots: [{ file: 'a.png', state: 'before' }, { file: 'b.png', state: 'after' }] }] }] }).length === 0;",
        "  const evidenceLayout = evidenceShape({ shots: [{ file: 'a.png', state: 'before' }, { file: 'b.png', state: 'after' }] });",
        "  const evidenceMatched = evidenceProves({ proves: ['works'] }, 'It works cleanly');",
        "  const pngMatches = mediaBytesMatch('png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));",
        "  const mediaRef = resolveDocumentMedia('docs/backlog/done/demo.md', '../../assets/demo/shot.png');",
        "  const svgRefused = resolveDocumentMedia('docs/backlog/done/demo.md', '../../assets/demo/icon.svg').state === 'refused';",
        "  const mediaBefore = documentMediaState('before');",
        "  const mediaMentions = documentMediaMentions('![Shot](../../assets/demo/shot.png)').length;",
        "  const mediaMoments = documentMediaMoments('docs/a.md', '[0:05](assets/a/take.mp4#t=5)').length;",
        "  const mediaQueryOk = DocumentMediaQuerySchema.safeParse({ repoKey: 'acme/app', doc: 'docs/a.md', src: 'assets/a/shot.png' }).success;",
        '  return {',
        '    changelogVersions: changelog.map((section) => section.version),',
        '    publicChangelogOk: publicCheck.ok,',
        "    rewrittenHasBlob: rewritten.includes('https://github.com/example/app/blob/v1.0.0/GUIDE.md'),",
        '    pubOversizedStatus: pubOversized.status,',
        "    ciRunAdditiveOk: ciRunAdditive.status === 'ok' && ciRunAdditive.run.runId === 52099177296 && CI_RUN_ACTIVE_CACHE_TTL_MS === 15000 && CI_RUN_COMPLETED_CACHE_TTL_MS === 86400000,",
        '    cursorOk,',
        '    passportRepo: passport.identity.repositoryId,',
        '    describedIcon: described.presentation?.icon,',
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
        '    docBlockRetiredRefused,',
        '    docBlockChecks,',
        '    docBlockRecords,',
        '    docBlockSchemas,',
        '    evidenceDir,',
        '    evidenceOk,',
        '    evidenceLayout,',
        '    evidenceMatched,',
        '    pngMatches,',
        '    mediaDir: DOCUMENT_ASSETS_DIR,',
        "    mediaResolved: mediaRef.state === 'repository' ? mediaRef.path : null,",
        '    svgRefused,',
        '    mediaBefore,',
        '    mediaMentions,',
        '    mediaMoments,',
        '    mediaQueryOk,',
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
        '      typeof CiRunSummarySchema.safeParse,',
        '      typeof NodeCiRunSnapshotSchema.safeParse,',
        '      typeof NodeTargetsReadResultSchema.safeParse,',
        '      typeof verifyNodeSourceEvidence,',
        '      typeof verifyReleaseReceiptEvidence,',
        '      typeof verifyReleaseReceiptEvidenceWeb,',
        '      typeof CalloutSchema.safeParse,',
        '      typeof EvidenceManifestSchema.safeParse,',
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
      ciRunAdditiveOk: true,
      cursorOk: true,
      describedIcon: 'lucide:rocket',
      passportRepo: 'example/app',
      passportShortName: 'App',
      rolesCount: 6,
      sessionName: 'worker',
      relationsCount: 1,
      relationsIssues: 0,
      docId: 'example/app:docs/backlog/planned/2026-11-28-a.md',
      graphIssues: 1,
      footprintCount: 1,
      researchFields: 20,
      requirementsMatched: true,
      waitingMatched: true,
      epochProblems: 1,
      docBlockOk: true,
      docBlockRetiredRefused: true,
      docBlockChecks: 0,
      docBlockRecords: 1,
      docBlockSchemas: 10,
      evidenceDir: 'docs/evidence/2026-12-27-demo',
      evidenceOk: true,
      evidenceLayout: 'compare',
      evidenceMatched: true,
      pngMatches: true,
      mediaDir: 'assets',
      mediaResolved: 'docs/assets/demo/shot.png',
      svgRefused: true,
      mediaBefore: 'before',
      mediaMentions: 1,
      mediaMoments: 1,
      mediaQueryOk: true,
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
    const sourceManifest: { exports: Record<string, string> } = JSON.parse(
      await readFile(path.join(sdkRoot, 'package.json'), 'utf8'),
    );
    const packedManifest: {
      exports: Record<string, string | { types?: string; default?: string }>;
    } = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));

    const dtsToSourcePath = (dtsRelPath: string) =>
      dtsRelPath
        .replace(/^types\//, '')
        .replace(/\.d\.ts$/, '.ts')
        .replace(/\.d\.mts$/, '.mts')
        .replace(/\.d\.cts$/, '.cts');

    for (const subpath of BROWSER_SAFE_EXPORTS) {
      const entryExport = packedManifest.exports[subpath];
      expect(typeof entryExport).toBe('object');
      const typesEntry =
        typeof entryExport === 'object' && entryExport !== null
          ? entryExport.types
          : undefined;
      expect(typesEntry).toBeDefined();
      if (!typesEntry) continue;
      const sourceTarget = sourceManifest.exports[subpath];
      expect(sourceTarget).toBeDefined();
      if (!sourceTarget) continue;

      const sourceGraph = await inspectBrowserImportGraph(
        path.resolve(sdkRoot, sourceTarget),
        sdkRoot,
        { includeTypeOnly: true },
      );
      const sourceFiles = new Set(sourceGraph.visitedPaths);
      const closure = await inspectDeclarationClosure(
        path.resolve(packageDir, typesEntry),
        packageDir,
      );
      expect(closure.unresolved).toEqual([]);
      expect(closure.visitedFiles.length).toBeGreaterThan(0);

      /* Every emitted .d.ts in a browser-safe closure must belong to its browser-safe source graph. */
      const extraDeclarations = closure.visitedFiles.filter(
        (file) => !sourceFiles.has(dtsToSourcePath(file)),
      );
      expect(extraDeclarations).toEqual([]);

      if (subpath === './release/contracts') {
        expect(typesEntry).toBe('./types/release/src/release-contracts.d.ts');
        expect(
          closure.visitedFiles.some(
            (file) =>
              file.endsWith('/read-only.d.ts') ||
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

    /* No emitted declaration under types/release/src/node/ may reference ../../read-only.js. */
    const nodeTypesDir = path.join(packageDir, 'types/release/src/node');
    const nodeReadOnlyLeaks: string[] = [];
    for (const entry of await readdir(nodeTypesDir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
      const fullPath = path.join(entry.parentPath, entry.name);
      const content = await readFile(fullPath, 'utf8');
      if (content.includes('read-only.js')) {
        nodeReadOnlyLeaks.push(path.relative(packageDir, fullPath).replaceAll('\\', '/'));
      }
    }
    expect(nodeReadOnlyLeaks).toEqual([]);

    /* A consumer importing solely stitchdevkit/release/contracts emits .d.ts with zero read-only references. */
    const consumerRoot = path.join(root, 'consumer');
    await mkdir(path.join(consumerRoot, 'src'), { recursive: true });
    await mkdir(path.join(consumerRoot, 'node_modules'), { recursive: true });
    await cp(packageDir, path.join(consumerRoot, 'node_modules/stitchdevkit'), {
      recursive: true,
    });
    await symlink(
      path.dirname(Bun.resolveSync('zod/package.json', sdkRoot)),
      path.join(consumerRoot, 'node_modules/zod'),
    );
    await writeFile(
      path.join(consumerRoot, 'src/contracts-consumer.ts'),
      [
        'import {',
        '  NodeEventSchema,',
        '  NodeRouteLogEventSchema,',
        '  NodeRouteLogsPageSchema,',
        '  NodeSnapshotSchema,',
        '  NodeTargetLogLineSchema,',
        '  NodeTargetLogPageSchema,',
        '  type NodeEvent,',
        '  type NodeRouteLogEvent,',
        '  type NodeRouteLogsPage,',
        '  type NodeSnapshot,',
        '  type NodeTargetLogLine,',
        "} from 'stitchdevkit/release/contracts';",
        '',
        'export const logLineSchema = NodeTargetLogLineSchema;',
        'export const logPageSchema = NodeTargetLogPageSchema;',
        'export const routeLogEventSchema = NodeRouteLogEventSchema;',
        'export const routeLogsPageSchema = NodeRouteLogsPageSchema;',
        'export const eventSchema = NodeEventSchema;',
        'export const snapshotSchema = NodeSnapshotSchema;',
        'export function sampleLogStream(line: NodeTargetLogLine) { return line.stream; }',
        'export function sampleRouteSource(event: NodeRouteLogEvent) { return event.source; }',
        'export function sampleRoutePageSource(page: NodeRouteLogsPage) { return page.sources[0]; }',
        'export function sampleEventKind(event: NodeEvent) { return event.kind; }',
        'export function sampleSnapshotNode(snapshot: NodeSnapshot) { return snapshot.nodeId; }',
      ].join('\n'),
    );
    const tscBin = path.join(
      path.dirname(Bun.resolveSync('typescript/package.json', sdkRoot)),
      'bin/tsc',
    );
    for (const mode of [
      { name: 'bundler', module: 'ESNext', moduleResolution: 'bundler' },
      { name: 'nodenext', module: 'NodeNext', moduleResolution: 'NodeNext' },
    ]) {
      const tsconfigPath = path.join(consumerRoot, `tsconfig.${mode.name}.json`);
      const outDir = path.join(consumerRoot, `dist-${mode.name}`);
      await writeFile(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: mode.module,
            moduleResolution: mode.moduleResolution,
            strict: true,
            declaration: true,
            emitDeclarationOnly: true,
            rootDir: './src',
            outDir: `./dist-${mode.name}`,
            skipLibCheck: false,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await requireProcess(['bun', tscBin, '-p', tsconfigPath], consumerRoot);
      const emittedDts = await readFile(
        path.join(outDir, 'contracts-consumer.d.ts'),
        'utf8',
      );
      expect(emittedDts).toContain('stitchdevkit/release/contracts');
      expect(emittedDts).toContain('OpenEnumValue');
      expect(emittedDts).not.toContain('stitchdevkit/release/read-only');
      expect(emittedDts).not.toContain('read-only');
    }

    const mutatedRoot = path.join(root, 'mutated');
    await cp(path.join(packageDir, 'types'), path.join(mutatedRoot, 'types'), {
      recursive: true,
    });
    const logsContractDts = path.join(
      mutatedRoot,
      'types/release/src/node/logs/contract.d.ts',
    );
    const originalLogsContractDts = await readFile(logsContractDts, 'utf8');
    expect(originalLogsContractDts).toContain(
      'import("../../contract/node-contract-shape.js").OpenEnumValue',
    );
    await writeFile(
      logsContractDts,
      originalLogsContractDts.replace(
        'import("../../contract/node-contract-shape.js").OpenEnumValue',
        'import("../../read-only.js").OpenEnumValue',
      ),
    );
    const leakedReadOnly = await inspectDeclarationClosure(
      path.join(mutatedRoot, 'types/release/src/release-contracts.d.ts'),
      mutatedRoot,
    );
    expect(leakedReadOnly.visitedFiles).toContain('types/release/src/read-only.d.ts');
    await writeFile(logsContractDts, originalLogsContractDts);

    const observationDts = path.join(
      mutatedRoot,
      'types/release/src/contract/observation.d.ts',
    );
    const originalObservationDts = await readFile(observationDts, 'utf8');
    await writeFile(
      observationDts,
      [
        "import type { ReleaseProject } from './project.js';",
        "export type { statOrNull } from '../../../src/fs-presence.js';",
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
    expect(leaked.externals).toContain('stitchkit/process');
    expect(
      leaked.externals.some(
        (spec) => spec.startsWith('stitchkit/') && spec !== 'stitchkit/primitives',
      ),
    ).toBe(true);
  }, 120_000);
});
