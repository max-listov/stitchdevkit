import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  classifyReleaseEngineLayout,
  inspectConsumerLayout,
} from '../src/consumer-layout.ts';

const tempRoot = temporaryRoots();

const CANONICAL_SCRIPTS = {
  'quality:check': 'devkit quality check',
  gate: 'bun run check && bun run test',
  'release:prepare': 'cd scripts/release && bun install --frozen-lockfile',
  'release:check': 'bun run release:prepare && bun scripts/release/runner.ts check',
  deploy: 'bun run release:prepare && bun scripts/release/deploy.ts',
};

async function releaseBoundary(): Promise<{ consumerRoot: string; releaseRoot: string }> {
  const consumerRoot = await tempRoot('devkit-layout-');
  const releaseRoot = path.join(consumerRoot, 'scripts/release');
  await mkdir(releaseRoot, { recursive: true });
  await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"release"}\n');
  await writeFile(path.join(releaseRoot, 'bun.lock'), 'file:vendor/x-0.2.26.tgz\n');
  await writeFile(path.join(releaseRoot, 'runner.ts'), '// canonical runner fixture\n');
  return { consumerRoot, releaseRoot };
}

function ownedFiles(releaseRoot: string): string[] {
  return [path.join(releaseRoot, 'package.json'), path.join(releaseRoot, 'bun.lock')];
}

describe('consumer layout conventions', () => {
  test('distinguishes absent, adopted and partial release-engine layouts', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    const runner = path.join(releaseRoot, 'runner.ts');
    await rm(runner);

    expect(
      await classifyReleaseEngineLayout({
        consumerRoot,
        rootScripts: { deploy: 'bun run project:deploy' },
      }),
    ).toMatchObject({ state: 'absent' });
    await writeFile(runner, '// canonical runner fixture\n');
    expect(
      await classifyReleaseEngineLayout({
        consumerRoot,
        rootScripts: CANONICAL_SCRIPTS,
      }),
    ).toMatchObject({ state: 'adopted', releaseCheck: 'canonical' });
    expect(
      await classifyReleaseEngineLayout({
        consumerRoot,
        rootScripts: { 'release:check': 'bun run custom:check' },
      }),
    ).toMatchObject({
      state: 'partial',
      releaseCheck: 'custom',
      missingPrerequisites: ['canonical release:check', 'release:prepare'],
    });
  });

  /*
   * A project that keeps only its declaration has no runner file and no release package: with the
   * check the runner file asks for, those are missing prerequisites; with `devkit release check`
   * they are the layout. A runner file or a release package left behind is named, because the
   * generated runner would compete with the one and the bin would run beside the other.
   */
  test('reads the declaration alone with devkit release check as adopted, and names what competes with it', async () => {
    const consumerRoot = await tempRoot('devkit-layout-declaration-');
    const releaseRoot = path.join(consumerRoot, 'scripts/release');
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'declaration.ts'), 'export {};\n');
    const scripts = { 'release:check': 'devkit release check' };
    expect(
      await classifyReleaseEngineLayout({
        consumerRoot,
        rootScripts: { 'release:check': CANONICAL_SCRIPTS['release:check'] },
      }),
    ).toMatchObject({
      state: 'partial',
      missingPrerequisites: ['release:prepare', 'scripts/release/runner.ts'],
    });
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: scripts }),
    ).toEqual({
      state: 'adopted',
      releaseCheck: 'declaration',
      hasReleasePrepare: false,
      hasCanonicalRunner: false,
      hasDeclaration: true,
      hasReleasePackage: false,
      missingPrerequisites: [],
    });
    expect(
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: scripts,
        version: null,
        updaterOwnedFiles: [],
      }),
    ).not.toContainEqual(
      expect.objectContaining({ id: 'layout-release-engine-partial' }),
    );
    await writeFile(path.join(releaseRoot, 'runner.ts'), '// left behind\n');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"release"}\n');
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: scripts }),
    ).toMatchObject({
      state: 'partial',
      missingPrerequisites: [
        'no scripts/release/runner.ts',
        'no scripts/release/package.json',
      ],
    });
    await rm(path.join(releaseRoot, 'runner.ts'));
    await rm(path.join(releaseRoot, 'package.json'));
    await rm(path.join(releaseRoot, 'declaration.ts'));
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: scripts }),
    ).toMatchObject({
      state: 'partial',
      missingPrerequisites: [
        'devkit.config.ts, scripts/release(s)/project-config.ts, scripts/release(s)/declaration.ts, or package.json stitchdevkit.releaseModule',
      ],
    });
  });

  test('recognizes dual-install declaration-only layout with release:prepare and refuses leftover runner or missing boundary', async () => {
    const consumerRoot = await tempRoot('devkit-layout-dual-declaration-');
    const releaseRoot = path.join(consumerRoot, 'scripts/release');
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'project-config.ts'), 'export {};\n');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"release"}\n');
    await writeFile(path.join(releaseRoot, 'bun.lock'), '{}\n');
    const dualScripts = {
      'quality:check': 'devkit quality check',
      gate: 'bun run check && bun run test',
      'release:prepare': 'cd scripts/release && bun install --frozen-lockfile',
      'release:check': 'bun run release:prepare && devkit release check',
      deploy: 'bun run release:prepare && devkit release deploy',
    };

    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: dualScripts }),
    ).toEqual({
      state: 'adopted',
      releaseCheck: 'prepared-declaration',
      hasReleasePrepare: true,
      hasCanonicalRunner: false,
      hasDeclaration: true,
      hasReleasePackage: true,
      missingPrerequisites: [],
    });
    expect(
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: dualScripts,
        version: null,
        updaterOwnedFiles: ownedFiles(releaseRoot),
      }),
    ).toEqual([]);

    // Negative control: leftover scripts/release/runner.ts fails layout check.
    await writeFile(path.join(releaseRoot, 'runner.ts'), '// leftover\n');
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: dualScripts }),
    ).toMatchObject({
      state: 'partial',
      releaseCheck: 'prepared-declaration',
      missingPrerequisites: ['no scripts/release/runner.ts'],
    });
    const withRunnerFindings = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: dualScripts,
      version: null,
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    expect(withRunnerFindings).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        blocking: true,
        detail: expect.stringContaining('no scripts/release/runner.ts'),
      }),
    );
    await rm(path.join(releaseRoot, 'runner.ts'));

    // Negative control: missing release:prepare with scripts/release/package.json fails layout check.
    const { 'release:prepare': _droppedPrepare, ...withoutPrepare } = dualScripts;
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: withoutPrepare }),
    ).toMatchObject({
      state: 'partial',
      releaseCheck: 'prepared-declaration',
      missingPrerequisites: ['release:prepare'],
    });
    expect(
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: withoutPrepare,
        version: null,
        updaterOwnedFiles: ownedFiles(releaseRoot),
      }),
    ).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        blocking: true,
        detail: expect.stringContaining('release:prepare'),
      }),
    );

    // Negative control: bare `devkit release check` with scripts/release/package.json still fails.
    expect(
      await classifyReleaseEngineLayout({
        consumerRoot,
        rootScripts: { ...withoutPrepare, 'release:check': 'devkit release check' },
      }),
    ).toMatchObject({
      state: 'partial',
      releaseCheck: 'declaration',
      missingPrerequisites: ['no scripts/release/package.json'],
    });

    // Negative control: prepared-declaration without scripts/release/package.json fails layout check.
    await rm(path.join(releaseRoot, 'package.json'));
    expect(
      await classifyReleaseEngineLayout({ consumerRoot, rootScripts: dualScripts }),
    ).toMatchObject({
      state: 'partial',
      releaseCheck: 'prepared-declaration',
      missingPrerequisites: ['scripts/release/package.json'],
    });
  });

  test('reports a graph kept as code and a missing canonical script', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    await writeFile(
      path.join(releaseRoot, 'component-graph.ts'),
      'export const componentGraph = {};\n',
    );
    const { 'quality:check': _dropped, ...withoutQuality } = CANONICAL_SCRIPTS;

    const findings = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: withoutQuality,
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });

    expect(findings.map((finding) => finding.id).sort()).toEqual([
      'layout-canonical-scripts',
      'layout-graph-as-data',
    ]);
    expect(
      findings.find((finding) => finding.id === 'layout-canonical-scripts')?.detail,
    ).toContain('quality:check');
  });

  test('accepts devkit:verify --gate in place of a separate gate script when the consumer gate resolves cleanly', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
    await writeFile(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({ schemaVersion: 1, commands: ['bun run check'] }),
    );
    const { gate: _droppedGate, ...withoutGate } = CANONICAL_SCRIPTS;
    const withDevkitVerify = {
      ...withoutGate,
      'devkit:verify': 'devkit verify --gate .',
    };

    expect(
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: withDevkitVerify,
        version: '0.2.26',
        updaterOwnedFiles: ownedFiles(releaseRoot),
      }),
    ).toEqual([]);

    /* Also accepts the legacy bin form `devkit-verify --gate .` with default check+test scripts when .devkit/gate.json is absent. */
    await rm(path.join(consumerRoot, '.devkit/gate.json'));
    expect(
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: {
          ...withoutGate,
          check: 'tsc --noEmit',
          test: 'bun test',
          'devkit:verify': 'devkit-verify --gate .',
        },
        version: '0.2.26',
        updaterOwnedFiles: ownedFiles(releaseRoot),
      }),
    ).toEqual([]);

    /* Negative control 1: devkit:verify without --gate does not run the gate. */
    const withoutGateFlag = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: {
        ...withoutGate,
        check: 'tsc --noEmit',
        test: 'bun test',
        'devkit:verify': 'devkit verify .',
      },
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    expect(
      withoutGateFlag.find((finding) => finding.id === 'layout-canonical-scripts')
        ?.detail,
    ).toContain('gate');

    /* Negative control 2: devkit:verify --gate without .devkit/gate.json and missing default scripts still flags gate. */
    const withoutDeclaredOrDefault = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: withDevkitVerify,
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    expect(
      withoutDeclaredOrDefault.find(
        (finding) => finding.id === 'layout-canonical-scripts',
      )?.detail,
    ).toContain('gate');

    /* Negative control 3: invalid .devkit/gate.json fails closed and still flags gate. */
    await writeFile(
      path.join(consumerRoot, '.devkit/gate.json'),
      '{"schemaVersion":99}\n',
    );
    const withInvalidGate = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: {
        ...withDevkitVerify,
        check: 'tsc --noEmit',
        test: 'bun test',
      },
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    expect(
      withInvalidGate.find((finding) => finding.id === 'layout-canonical-scripts')
        ?.detail,
    ).toContain('gate');

    /* Negative control 4: a non-canonical script name (e.g. `verify`) does not satisfy `gate`. */
    await writeFile(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({ schemaVersion: 1, commands: ['bun run check'] }),
    );
    const withNonCanonicalName = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: {
        ...withoutGate,
        verify: 'devkit verify --gate .',
      },
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    expect(
      withNonCanonicalName.find((finding) => finding.id === 'layout-canonical-scripts')
        ?.detail,
    ).toContain('gate');
  });

  test('accepts a graph kept as data with every canonical script declared', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    await writeFile(
      path.join(releaseRoot, 'component-graph.json'),
      '{"schemaVersion":2,"components":{}}\n',
    );

    const findings = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: CANONICAL_SCRIPTS,
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });

    expect(findings).toEqual([]);
  });

  test('blocks a custom local check and gives the exact isolated command', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    const findings = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: { ...CANONICAL_SCRIPTS, 'release:check': 'bun run gate' },
      version: null,
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });
    const releaseCheckFinding = findings.find(
      (finding) => finding.id === 'layout-release-check-command',
    );
    expect(releaseCheckFinding?.blocking).toBe(true);
    expect(releaseCheckFinding?.detail).toContain('bun scripts/release/runner.ts check');
    /*
     * The precondition travels with the instruction: a step inlined only in the
     * replaced script stops running once the graph owns execution, and following
     * the remediation without declaring it first silently shrinks the check.
     */
    expect(releaseCheckFinding?.detail).toContain('component graph');
    expect(releaseCheckFinding?.detail).toContain('stops running');
    expect(
      findings.find((finding) => finding.id === 'layout-release-engine-partial')
        ?.blocking,
    ).toBe(true);
  });

  test('reports a version named by consumer-owned files only', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    await writeFile(
      path.join(releaseRoot, 'component-graph.json'),
      '{"schemaVersion":2,"components":{}}\n',
    );
    /*
     * The updater rewrites package.json and bun.lock, and their `file:` specs
     * name the version by construction. Only what the consumer maintains counts.
     */
    await writeFile(
      path.join(releaseRoot, 'project-config.ts'),
      "identityFiles: ['vendor/stitchdevkit/stitchdevkit-0.2.26.manifest.json'],\n",
    );

    const findings = await inspectConsumerLayout({
      consumerRoot,
      releaseRoot,
      rootScripts: CANONICAL_SCRIPTS,
      version: '0.2.26',
      updaterOwnedFiles: ownedFiles(releaseRoot),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.id).toBe('layout-version-free');
    expect(findings[0]?.detail).toContain('project-config.ts');
    expect(findings[0]?.detail).not.toContain('bun.lock');
  });

  /**
   * The rule bans a pin that will go stale, and a comment is not one.
   *
   * An upgrade changed an adapter signature; the consumer fixed the call and
   * wrote down which version changed it. `doctor` then refused, and the only
   * way to clear the refusal was to delete the fact that dated the
   * explanation — the check reading source as raw text made prose and a pin
   * the same finding.
   */
  test('a version named in a comment is history, not a pin', async () => {
    const { consumerRoot, releaseRoot } = await releaseBoundary();
    await writeFile(
      path.join(releaseRoot, 'component-graph.json'),
      '{"schemaVersion":2,"components":{}}\n',
    );
    const parity = path.join(releaseRoot, 'project-parity.test.ts');
    await writeFile(
      parity,
      [
        '/* The adapter takes an inspection context since 0.2.26. */',
        "const context = { root: '.' }; // was a bare string before 0.2.26",
        'export const parity = context;',
        '',
      ].join('\n'),
    );

    const inspect = async () =>
      await inspectConsumerLayout({
        consumerRoot,
        releaseRoot,
        rootScripts: CANONICAL_SCRIPTS,
        version: '0.2.26',
        updaterOwnedFiles: ownedFiles(releaseRoot),
      });

    expect(await inspect()).toEqual([]);

    /* The same number as a value is exactly what the rule exists to catch. */
    await writeFile(parity, "export const suite = '0.2.26';\n");
    const findings = await inspect();
    expect(findings).toHaveLength(1);
    expect(findings[0]?.id).toBe('layout-version-free');
    expect(findings[0]?.detail).toContain('project-parity.test.ts');
  });
});
