import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { ensureGenerationBinary } from '../release/src/host-apps/install/surface-binary.ts';
import { checkReaderCatalog } from '../release/src/host-apps/reader-catalog-check.ts';
import { commandPublicationJournal } from '../release/src/publication/conductor.ts';
import { runFiniteCommand } from '../src/command.ts';
import { installedSdk } from '../src/installed-sdk-provider.ts';
import { buildPackageArtifact } from '../src/package-artifact.ts';
import { emitLibrary } from '../src/package-library-emit.ts';
import { stageLibrarySource } from '../src/package-library-source.ts';
import { linkLibraryCompiler } from './fixtures/library-compiler.ts';

const tempRoot = temporaryRoots();
const SEMANTIC_CLI = Bun.resolveSync('../quality/src/semantic-cli.ts', import.meta.dir);

const INJECTED_INSPECTOR_ENV = {
  BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
  BUN_INSPECT_CONNECT_TO: 'unix:///tmp/devkit-stale-inspector.sock',
  BUN_INSPECT_NOTIFY: 'unix:///tmp/devkit-inspector-notify.sock',
  BUN_INSPECT_PRELOAD: '/tmp/devkit-inspector-preload.ts',
  KEEP_ME: 'kept',
};

const CapturedInspectorEnvSchema = z.object({
  arg1: z.string().nullable().optional(),
  inspect: z.string().nullable(),
  connectTo: z.string().nullable(),
  notify: z.string().nullable(),
  preload: z.string().nullable(),
  kept: z.string().nullable(),
});

interface CapturedInspectorEnv {
  inspect: string | null;
  connectTo: string | null;
  notify: string | null;
  preload: string | null;
  kept: string | null;
}

const EXPECTED_STRIPPED: CapturedInspectorEnv = {
  inspect: null,
  connectTo: null,
  notify: null,
  preload: null,
  kept: 'kept',
};

async function withTemporaryEnvironment<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  action: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, { present: boolean; value: string | undefined }>();
  for (const key of Object.keys(overrides)) {
    previous.set(key, {
      present: Object.hasOwn(Bun.env, key),
      value: Bun.env[key],
    });
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  try {
    return await action();
  } finally {
    for (const [key, prior] of previous) {
      if (!prior.present || prior.value === undefined) delete Bun.env[key];
      else Bun.env[key] = prior.value;
    }
  }
}

async function writeEnvDumpScript(
  scriptPath: string,
  outputPath: string,
  options: { execPath?: string; append?: boolean } = {},
): Promise<void> {
  const redirect = options.append ? '>>' : '>';
  const line =
    'printf \'{"arg1":%s,"inspect":%s,"connectTo":%s,"notify":%s,"preload":%s,"kept":%s}\\n\' ' +
    '"$(if [ -n "$1" ]; then printf \'"%s"\' "$1"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT" ]; then printf \'"%s"\' "$BUN_INSPECT"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_CONNECT_TO" ]; then printf \'"%s"\' "$BUN_INSPECT_CONNECT_TO"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_NOTIFY" ]; then printf \'"%s"\' "$BUN_INSPECT_NOTIFY"; else printf null; fi)" ' +
    '"$(if [ -n "$BUN_INSPECT_PRELOAD" ]; then printf \'"%s"\' "$BUN_INSPECT_PRELOAD"; else printf null; fi)" ' +
    '"$(if [ -n "$KEEP_ME" ]; then printf \'"%s"\' "$KEEP_ME"; else printf null; fi)" ' +
    `${redirect} ${JSON.stringify(outputPath)}`;
  const tail = options.execPath
    ? `exec ${JSON.stringify(options.execPath)} "$@"\n`
    : 'exit 0\n';
  await writeFile(scriptPath, `#!/bin/sh\nset -e\n${line}\n${tail}`);
  await chmod(scriptPath, 0o755);
}

async function readCaptured(outputPath: string): Promise<CapturedInspectorEnv> {
  const parsed = CapturedInspectorEnvSchema.parse(
    JSON.parse(await readFile(outputPath, 'utf8')),
  );
  return {
    inspect: parsed.inspect,
    connectTo: parsed.connectTo,
    notify: parsed.notify,
    preload: parsed.preload,
    kept: parsed.kept,
  };
}

describe('internal Bun spawns strip inherited BUN_INSPECT* variables', () => {
  test('negative control: ambient runFiniteCommand passes BUN_INSPECT* through to children', async () => {
    const root = await tempRoot('inspector-negative-control-');
    const output = path.join(root, 'seen.json');
    const probe = path.join(root, 'probe.sh');
    await writeEnvDumpScript(probe, output);
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      const outcome = await runFiniteCommand({
        argv: [probe],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4096 } },
        timeoutMs: 10_000,
      });
      expect(outcome.exitCode).toBe(0);
    });
    expect(await readCaptured(output)).toEqual({
      inspect: INJECTED_INSPECTOR_ENV.BUN_INSPECT,
      connectTo: INJECTED_INSPECTOR_ENV.BUN_INSPECT_CONNECT_TO,
      notify: INJECTED_INSPECTOR_ENV.BUN_INSPECT_NOTIFY,
      preload: INJECTED_INSPECTOR_ENV.BUN_INSPECT_PRELOAD,
      kept: 'kept',
    });
  });

  test('checkReaderCatalog strips BUN_INSPECT* while preserving ambient non-inspector env', async () => {
    const root = await tempRoot('inspector-reader-catalog-');
    const output = path.join(root, 'seen.json');
    const reader = path.join(root, 'reader.sh');
    await writeEnvDumpScript(reader, output);
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      await checkReaderCatalog(reader, path.join(root, 'catalog.json'));
    });
    expect(await readCaptured(output)).toEqual(EXPECTED_STRIPPED);
  });

  test('commandPublicationJournal strips BUN_INSPECT* when spawning publication-observe', async () => {
    const root = await tempRoot('inspector-conductor-');
    const output = path.join(root, 'seen.json');
    const command = path.join(root, 'publication-observe.sh');
    await writeEnvDumpScript(command, output);
    const journal = commandPublicationJournal({ command });
    const failure = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      journal(
        {
          identity: {
            projectId: 'example',
            registry: 'npm',
            packageName: 'example-pkg',
          },
          id: 'run-1',
          version: '1.0.0',
          sha: '0123456789abcdef0123456789abcdef01234567',
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
        },
        { stage: 'publish', state: 'running', durationMs: null },
      ),
    );
    expect(failure).toBeNull();
    expect(await readCaptured(output)).toEqual(EXPECTED_STRIPPED);
  });

  test('ensureGenerationBinary strips BUN_INSPECT* when invoking the surface compiler', async () => {
    const root = await tempRoot('inspector-surface-binary-');
    const packageRoot = path.join(root, 'pkg');
    const libraryRoot = path.join(root, 'lib');
    const versionRoot = path.join(libraryRoot, '1.0.0');
    const output = path.join(root, 'seen.json');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), '{"name":"surface-pkg"}\n');
    await writeFile(path.join(packageRoot, 'entry.ts'), 'export {};\n');
    await writeFile(
      path.join(packageRoot, 'compiler.ts'),
      [
        "import { writeFileSync } from 'node:fs';",
        'const target = process.argv[3];',
        "if (!target) throw new Error('missing output path');",
        `writeFileSync(${JSON.stringify(output)}, JSON.stringify({`,
        '  inspect: Bun.env.BUN_INSPECT ?? null,',
        '  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
        '  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
        '  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
        '  kept: Bun.env.KEEP_ME ?? null,',
        '}));',
        "writeFileSync(target, '#!/bin/sh\\nexit 0\\n');",
        '',
      ].join('\n'),
    );
    await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, async () => {
      await ensureGenerationBinary({
        installer: { packageRoot },
        surface: {
          binary: 'devkit-bin',
          compiler: './compiler.ts',
          source: 'entry.ts',
          commands: ['devkit'],
        },
        libraryRoot,
        version: '1.0.0',
        versionRoot,
        executable: path.join(versionRoot, 'devkit-bin'),
      });
    });
    expect(await readCaptured(output)).toEqual(EXPECTED_STRIPPED);
  });

  test('installedSdk strips BUN_INSPECT* when running the fresh Bun resolver', async () => {
    const root = await tempRoot('inspector-installed-sdk-');
    const pkgDir = path.join(root, 'node_modules', 'demo-sdk');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'demo-sdk',
        version: '1.0.0',
        main: './index.js',
        exports: { '.': './index.js' },
      }),
    );
    await writeFile(path.join(pkgDir, 'index.js'), 'export const ok = true;\n');
    const output = path.join(root, 'seen.json');
    const bunShim = path.join(root, 'bun-shim.sh');
    await writeEnvDumpScript(bunShim, output, { execPath: process.execPath });
    const provider = await withTemporaryEnvironment(INJECTED_INSPECTOR_ENV, () =>
      installedSdk('demo-sdk', root, bunShim),
    );
    expect(provider.metadata.name).toBe('demo-sdk');
    expect(await readCaptured(output)).toEqual(EXPECTED_STRIPPED);
  });

  test('devkit quality test strips BUN_INSPECT* from its child bun test workers', async () => {
    const root = await tempRoot('inspector-quality-test-runner-');
    const output = path.join(root, 'seen.json');
    const preloadLog = path.join(root, 'preload.log');
    const preload = path.join(root, 'preload.ts');
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(preloadLog)}, \`\${process.pid}\\n\`);\n`,
    );
    await writeFile(
      path.join(root, 'probe.test.ts'),
      [
        "import { expect, test } from 'bun:test';",
        "import { writeFileSync } from 'node:fs';",
        "test('child sees no inspector variables', () => {",
        `  writeFileSync(${JSON.stringify(output)}, JSON.stringify({`,
        '    inspect: Bun.env.BUN_INSPECT ?? null,',
        '    connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
        '    notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
        '    preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
        '    kept: Bun.env.KEEP_ME ?? null,',
        '  }));',
        '  expect(Bun.env.BUN_INSPECT_CONNECT_TO).toBeUndefined();',
        '});',
        '',
      ].join('\n'),
    );
    const ran = await runProcess([process.execPath, SEMANTIC_CLI, 'test'], root, {
      environmentWith: {
        BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
        BUN_INSPECT_CONNECT_TO: `unix://${path.join(root, 'stale.sock')}`,
        BUN_INSPECT_NOTIFY: `unix://${path.join(root, 'notify.sock')}`,
        BUN_INSPECT_PRELOAD: preload,
        KEEP_ME: 'kept',
      },
      timeoutMs: 30_000,
    });
    expect(ran.exitCode, ran.stderr).toBe(0);
    expect(await readCaptured(output)).toEqual(EXPECTED_STRIPPED);
    /* Only the outer CLI ran preload; runTestCommand stripped BUN_INSPECT_PRELOAD before spawning bun test. */
    const preloadPids = (await readFile(preloadLog, 'utf8')).trim().split('\n');
    expect(preloadPids).toHaveLength(1);
  }, 60_000);

  test('buildPackageArtifact strips BUN_INSPECT* when spawning bun pm pack', async () => {
    const root = await tempRoot('inspector-package-artifact-');
    const packageRoot = path.join(root, 'pkg');
    const outputRoot = path.join(root, 'out');
    const binDir = path.join(root, 'bin');
    const logPath = path.join(root, 'spawns.jsonl');
    await mkdir(path.join(packageRoot, 'src'), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'inspector-pack-fixture',
        version: '0.1.0',
        type: 'module',
        files: ['src'],
        exports: { '.': './src/index.js' },
      }),
    );
    await writeFile(path.join(packageRoot, 'src/index.js'), 'export const value = 1;\n');
    await requireProcess(['git', 'init', '-q'], packageRoot);
    await requireProcess(['git', 'config', 'user.name', 'Test'], packageRoot);
    await requireProcess(
      ['git', 'config', 'user.email', 'test@example.com'],
      packageRoot,
    );
    await requireProcess(['git', 'add', '.'], packageRoot);
    await requireProcess(['git', 'commit', '-q', '-m', 'init'], packageRoot);

    const bunShim = path.join(binDir, 'bun');
    await writeEnvDumpScript(bunShim, logPath, {
      execPath: process.execPath,
      append: true,
    });
    const currentPath = Bun.env.PATH ?? '';
    await withTemporaryEnvironment(
      {
        ...INJECTED_INSPECTOR_ENV,
        PATH: `${binDir}${path.delimiter}${currentPath}`,
      },
      async () => {
        await buildPackageArtifact({
          packageRoot,
          outputRoot,
          libraryCacheRoot: null,
        });
      },
    );
    const lines = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => CapturedInspectorEnvSchema.parse(JSON.parse(line)));
    expect(lines.some((entry) => entry.arg1 === 'pm')).toBe(true);
    for (const entry of lines) {
      expect({
        inspect: entry.inspect,
        connectTo: entry.connectTo,
        notify: entry.notify,
        preload: entry.preload,
        kept: entry.kept,
      }).toEqual(EXPECTED_STRIPPED);
    }
  }, 60_000);

  test('emitLibrary strips BUN_INSPECT* when spawning bun tsc', async () => {
    const root = await tempRoot('inspector-library-emit-');
    const packageRoot = path.join(root, 'pkg');
    const staged = path.join(root, 'staged');
    const scratch = path.join(root, 'scratch');
    const binDir = path.join(root, 'bin');
    const logPath = path.join(root, 'spawns.jsonl');
    await mkdir(path.join(packageRoot, 'src'), { recursive: true });
    await mkdir(path.join(packageRoot, 'release/src'), { recursive: true });
    await mkdir(path.join(packageRoot, 'quality/src'), { recursive: true });
    await mkdir(scratch, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await linkLibraryCompiler(root);
    await writeFile(path.join(packageRoot, 'package.json'), '{}');
    await writeFile(
      path.join(packageRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'Preserve',
          moduleResolution: 'Bundler',
          strict: true,
          skipLibCheck: true,
          types: ['bun'],
        },
      }),
    );
    await writeFile(path.join(packageRoot, 'src/index.ts'), 'export const value = 1;\n');
    await writeFile(
      path.join(packageRoot, 'release/src/index.ts'),
      'export const releaseValue = 2;\n',
    );
    await writeFile(
      path.join(packageRoot, 'quality/src/index.ts'),
      'export const qualityValue = 3;\n',
    );
    await stageLibrarySource({
      packageRoot,
      staged,
      files: ['src', 'release/src', 'quality/src'],
    });

    const bunShim = path.join(binDir, 'bun');
    await writeEnvDumpScript(bunShim, logPath, {
      execPath: process.execPath,
      append: true,
    });
    const currentPath = Bun.env.PATH ?? '';
    await withTemporaryEnvironment(
      {
        ...INJECTED_INSPECTOR_ENV,
        PATH: `${binDir}${path.delimiter}${currentPath}`,
      },
      async () => {
        await emitLibrary(packageRoot, staged, scratch, { cacheRoot: null });
      },
    );
    const lines = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => CapturedInspectorEnvSchema.parse(JSON.parse(line)));
    expect(
      lines.some((entry) => typeof entry.arg1 === 'string' && entry.arg1.endsWith('tsc')),
    ).toBe(true);
    for (const entry of lines) {
      expect({
        inspect: entry.inspect,
        connectTo: entry.connectTo,
        notify: entry.notify,
        preload: entry.preload,
        kept: entry.kept,
      }).toEqual(EXPECTED_STRIPPED);
    }
  }, 60_000);
});
