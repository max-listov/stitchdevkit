import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PolicyDeclaration } from '../../packages/sdk/quality/src/policy-declaration.ts';
import {
  materialisePolicy,
  packagePluginNames,
  packagePluginPath,
} from '../../packages/sdk/quality/src/policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../../packages/sdk/quality/src/policy-restricted-imports.ts';
import { compilerThreadArguments } from '../../packages/sdk/src/compiler-threads.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../../packages/sdk/src/consumer-update/owner-protocol.ts';
import { readPackedRuntimeGraph } from '../../packages/sdk/src/packed-package.ts';
import { shellQuote } from '../../packages/sdk/src/shell-quote.ts';
import { compilerSlotPrefix } from './compiler-slot-command.ts';
import { installReleaseAlongside, json } from './consumer-canary-suite.ts';
import { requireProcess } from './run-process.ts';

/** The Zod range DevKit asks the project to provide as its one copy. */
const SDK_ZOD_RANGE: string = JSON.parse(
  await readFile(
    path.resolve(import.meta.dir, '../../packages/sdk/package.json'),
    'utf8',
  ),
).peerDependencies.zod;

/**
 * The consumer's own typecheck, as its gate runs it; the host decides how many threads it may use.
 * The one in `scripts/release` is a compiler of about 1.4 GiB, so each holds one of the run's
 * compiler places like the compilers the tests start themselves.
 */
const typecheck = [
  ...compilerSlotPrefix(),
  'bunx',
  'tsc',
  '-p',
  'tsconfig.json',
  '--noEmit',
  ...compilerThreadArguments(),
].join(' ');

/** Run both typecheck boundaries concurrently (each still gated by `compilerSlotPrefix`). */
const parallelTypecheck = `sh -c ${shellQuote(
  `(${typecheck}) & p1=$!; (cd scripts/release && ${typecheck}) & p2=$!; wait "$p1"; r1=$?; wait "$p2"; r2=$?; if [ "$r1" -ne 0 ]; then exit "$r1"; fi; exit "$r2"`,
)}`;

/** JSON as Biome prints it at the preset's line width: objects stay open, a short array stays on its line. */
function biomeJson(value: unknown, depth = 0, lead = ''): string {
  const pad = '  '.repeat(depth);
  if (Array.isArray(value)) {
    const single = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
    if (pad.length + lead.length + single.length + 1 <= 90) return single;
    return `[\n${value.map((item) => `${pad}  ${biomeJson(item, depth + 1)}`).join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    return `{\n${entries
      .map(
        ([key, item]) =>
          `${pad}  ${JSON.stringify(key)}: ${biomeJson(item, depth + 1, `${JSON.stringify(key)}: `)}`,
      )
      .join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
}

const SDK_QUALITY_ROOT = path.resolve(import.meta.dir, '../../packages/sdk/quality');

/** The release the consumer starts on: the suite that was packed, and the signed record that vouches for it. */
interface CanaryHistoricalRelease {
  suiteManifestPath: string;
  record: Record<string, unknown>;
}

export async function createConsumer(
  root: string,
  historical: CanaryHistoricalRelease,
): Promise<void> {
  await writeFile(
    path.join(root, '.gitignore'),
    'node_modules/\n.devkit/archives/\n.release-artifacts/\n',
  );
  await json(path.join(root, 'package.json'), {
    name: 'devkit-canary',
    private: true,
    type: 'module',
    packageManager: `bun@${Bun.version}`,
    workspaces: ['packages/*'],
    /*
     * The canonical script names from release/templates/consumer, not an approximation
     * of them: this fixture is the only place DevKit runs its own published
     * layout, so a shape that drifts here makes the convention unverified.
     */
    scripts: {
      'quality:check': 'devkit quality check',
      verify: 'devkit verify --gate .',
      'quality:plugins': 'devkit quality plugins .devkit/plugins',
      gate: `bun run quality:check && ${parallelTypecheck}`,
      'release:check': 'bun run release:prepare && bun scripts/release/runner.ts check',
      'release:prepare':
        'cd scripts/release && bun install --frozen-lockfile --prefer-offline',
      'install:boundaries':
        'bun install --frozen-lockfile --prefer-offline && bun run release:prepare',
      deploy: 'bun run release:prepare && bun scripts/release/deploy.ts',
    },
    devDependencies: {
      '@biomejs/biome': '2.6.2',
      stitchdevkit: `file:.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
      '@types/bun': '1.4.5',
      /* Pinned: `bun-types` asks for `@types/node: *`, and DefinitelyTyped's `latest`
       * tag once pointed at an older line than bun's own declarations are written
       * against, so an unpinned consumer install typechecked bun's types red. The tag has
       * since caught up — 26.5.1 is both the newest line and `latest` — and the pin stays
       * anyway: a dist-tag is somebody else's publishing decision, and the last time it
       * moved it reddened three gates that had nothing to do with the change under test.
       * Bump it deliberately. */
      '@types/node': '26.5.1',
      typescript: '7.0.2',
    },
  });
  await json(path.join(root, 'scripts/release/package.json'), {
    name: 'devkit-canary-release',
    private: true,
    type: 'module',
    devDependencies: {
      stitchdevkit: `file:../../.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
      '@modelcontextprotocol/sdk': '1.32.0',
      /* The MCP SDK accepts any Zod from 3.25 on, so the registry decides which one the project
       * gets. DevKit takes the project's Zod as a peer, so the one copy the project declares is the
       * copy its declarations are typechecked against; this project declares DevKit's range. */
      zod: SDK_ZOD_RANGE,
      '@types/bun': '1.4.5',
      '@types/node': '26.5.1',
      typescript: '7.0.2',
    },
  });
  await json(path.join(root, 'packages/shared/package.json'), {
    name: '@canary/shared',
    private: true,
    type: 'module',
    exports: { '.': './src/index.ts' },
  });
  const archive = await installReleaseAlongside({
    root,
    manifestPath: historical.suiteManifestPath,
  });
  await json(path.join(root, '.devkit/dependencies.json'), {
    schemaVersion: 6,
    release: historical.record,
    archive: archive.receiptArchive,
    packageFiles: ['package.json', 'scripts/release/package.json'],
    runtimeGraphDigest: await readPackedRuntimeGraph(archive.archive),
  });
  await json(path.join(root, '.devkit/gate.json'), {
    schemaVersion: 1,
    commands: ['bun run release:check'],
    impact: { excludedPaths: ['docs/**'] },
    attestationPath: '.devkit/gates.json',
  });
  /*
   * The policy is materialised from this project's own declaration: the shipped
   * rules carry no directory names, so every boundary here is stated, not
   * inherited from a guess inside the library.
   */
  const canaryRules: PolicyDeclaration['deferred'] = {};
  const canaryBoundaries = { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null };
  await json(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { repositoryId: 'owner/canary' },
    rules: {
      biomeProfile: 'strict',
      deferred: canaryRules,
      boundaries: canaryBoundaries,
      scan: {
        roots: [
          'fixture.ts',
          'packages/shared/src/index.ts',
          'scripts/release/project.ts',
        ],
      },
    },
  });
  const materialised = materialisePolicy({
    declaration: {
      biomeProfile: 'strict',
      deferred: canaryRules,
      boundaries: canaryBoundaries,
    },
    packageRoot: SDK_QUALITY_ROOT,
  });
  await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });
  for (const [name, content] of materialised) {
    await writeFile(path.join(root, '.devkit/plugins', name), content);
  }
  /*
   * The half of the policy that is configuration rather than a plugin. A
   * consumer extends it beside the preset; without it the raw-dependency ban
   * never runs, and `quality:policy` says so by name rather than passing.
   */
  const declaration: PolicyDeclaration = {
    biomeProfile: 'strict',
    deferred: canaryRules,
    boundaries: canaryBoundaries,
  };
  await writeFile(
    path.join(root, '.devkit/plugins', RESTRICTED_IMPORTS_FILE),
    renderRestrictedImports(declaration),
  );
  await writeFile(
    path.join(root, 'biome.json'),
    `${biomeJson({
      extends: [
        'stitchdevkit/quality/biome',
        `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
      ],
      plugins: [
        ...[...materialised.keys()].map((name) => `./.devkit/plugins/${name}`),
        ...packagePluginNames({ declaration, packageRoot: SDK_QUALITY_ROOT }).map(
          packagePluginPath,
        ),
      ],
      /* Biome judges the code the project owns; the JSON this fixture writes is not formatted for it. */
      files: { includes: ['fixture.ts', 'packages/shared/src/**'] },
    })}\n`,
  );
  await json(path.join(root, 'tsconfig.json'), {
    compilerOptions: {
      strict: true,
      module: 'Preserve',
      moduleResolution: 'Bundler',
      types: ['bun'],
    },
    include: ['fixture.ts', 'packages/shared/src/**/*.ts'],
  });
  await json(path.join(root, 'scripts/release/tsconfig.json'), {
    compilerOptions: {
      strict: true,
      module: 'Preserve',
      moduleResolution: 'Bundler',
      types: ['bun'],
    },
    include: ['project.ts', 'deploy.ts', 'runner.ts'],
  });
  /* Declared as data so a tool reads the graph without executing consumer code. */
  await json(path.join(root, 'scripts/release/component-graph.json'), {
    schemaVersion: 5,
    components: {},
  });
  await writeFile(
    path.join(root, 'fixture.ts'),
    "import { canonicalDigest } from 'stitchdevkit';\n\nconsole.log(canonicalDigest({ canary: true }));\n",
  );
  await mkdir(path.join(root, 'packages/shared/src'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/shared/src/index.ts'),
    'export const canarySharedValue = 1;\n',
  );
  await writeFile(
    path.join(root, 'scripts/release/project.ts'),
    [
      "import path from 'node:path';",
      "import { defineReleaseProject } from 'stitchdevkit/release';",
      "import { createBunRuntimeAdapter, createSystemdSupervisor } from 'stitchdevkit/release/adapters';",
      'const root = path.resolve(import.meta.dir, "../..");',
      'export const project = defineReleaseProject({',
      "id:'canary',branch:'main',githubWorkflow:'deploy.yml',",
      "environmentLink:'.env',verificationReportFile:'runtime/verification.json',attemptReportFile:'runtime/attempt.json',bootstrapSeedMarkerFile:'runtime/bootstrap.json',",
      "stateDirectories:['logs','runtime'],retainedReleases:2,lockWaitSeconds:60,",
      "runtime:createBunRuntimeAdapter({packageFile:'package.json',lockfile:'bun.lock'}),",
      "processSupervisor:createSystemdSupervisor({processes:{fixture:{unit:'canary-fixture.service'}}}),",
      "commands:{gates:{executable:'bun',args:['run','gate']},install:{executable:'bun',args:['run','install:boundaries']},build:{executable:'bun',args:['-e','console.log(\"canary build\")']}},",
      /* The runner takes stitchdevkit from scripts/release, whose lock the identity names (release-runner-lock-unbound). */
      "candidate:{ttlSeconds:86400,identityFiles:['bun.lock','scripts/release/bun.lock']},",
      "runtimeErrorSignals:{errorLog:[],combinedLog:['\\\\bReferenceError\\\\b']},",
      "processes:[{name:'fixture',cwd:'.',executable:'fixture.ts',outputs:['fixture.ts'],stateRootEnv:[],logs:{out:'logs/out.log',error:'logs/error.log',combined:'logs/combined.log'}}],",
      "probes:[],recovery:{verificationFailure:{withoutDatabaseChanges:'rollback',withDatabaseChanges:'manual'}}",
      '});',
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(root, 'scripts/release/deploy.ts'),
    "import { runReleaseProjectCommand } from 'stitchdevkit/release';\n\nvoid runReleaseProjectCommand;\n",
  );
  await writeFile(
    path.join(root, 'scripts/release/runner.ts'),
    [
      "import path from 'node:path';",
      "import { defineReleaseDeployConfig, runReleaseProjectCommand } from 'stitchdevkit/release';",
      "import { project } from './project';",
      "const projectRoot = path.resolve(import.meta.dir, '../..');",
      'await runReleaseProjectCommand({',
      '  declaration: {',
      '    releaseDeployConfig: defineReleaseDeployConfig({',
      '      project,',
      '      projectRoot,',
      "      artifactRoot: path.join(projectRoot, '.release-artifacts'),",
      "      runnerEntrypoint: path.join(import.meta.dir, 'runner.ts'),",
      '    }),',
      '  },',
      '  projectRoot,',
      '  args: Bun.argv.slice(2),',
      '});',
      '',
    ].join('\n'),
  );
  await requireProcess(['git', 'init', '-q'], root);
  await requireProcess(['git', 'config', 'user.email', 'canary@devkit.local'], root);
  await requireProcess(['git', 'config', 'user.name', 'StitchDevKit Canary'], root);
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-qm', 'test: create consumer canary'], root);
}
