import { chmod, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { withCompilerSlot } from './compiler-admission.ts';
import { compilerThreadArguments } from './compiler-threads.ts';
import { rewriteEmittedDeclarations } from './package-library-declaration-rewrite.ts';
import {
  compileLibraryEmitOnce,
  libraryBuildCacheRoot,
  libraryEmitInputs,
} from './package-library-emit-cache.ts';
import { forEachLibraryFile } from './package-library-files.ts';

const SOURCE_DIRECTORIES = ['src', 'release/src', 'quality/src'];

async function rewriteDeclarationExtensions(typesRoot: string): Promise<void> {
  const declarations: string[] = [];
  await visitLibraryFiles(typesRoot, async (file) => {
    if (file.endsWith('.d.ts') || file.endsWith('.d.mts') || file.endsWith('.d.cts'))
      declarations.push(file);
  });
  await rewriteEmittedDeclarations(declarations);
}

export async function visitLibraryFiles(
  directory: string,
  action: (file: string) => Promise<void>,
) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await visitLibraryFiles(file, action);
    else if (entry.isFile()) await action(file);
    else throw new Error('Library source contains an unsafe entry');
  }
}

/**
 * What decides the compiler's output for a staged tree, with the tree as it is before the compiler
 * writes into it: the name the run's kept compilations give it, by this emitter's own compiler,
 * types and threads.
 */
export function libraryEmitKey(packageRoot: string, staged: string) {
  return libraryEmitInputs({
    packageRoot,
    staged,
    compilerManifest: Bun.resolveSync('typescript/package.json', packageRoot),
    typesManifest: Bun.resolveSync('@types/bun/package.json', packageRoot),
    threadArguments: compilerThreadArguments(),
  });
}

/**
 * One compiler run turns the staged TypeScript into the package's JavaScript and its
 * declarations. Source names the file it imports (`./a.ts`); the compiler writes `./a.js` into
 * the JavaScript, and the AST declaration pass rewrites relative `.ts` specifiers in emitted
 * `.d.ts` files to `./a.js` so consumers typecheck under `Bundler` and `NodeNext` with
 * `skipLibCheck: false` and without `allowImportingTsExtensions`.
 */
export async function emitLibrary(
  packageRoot: string,
  staged: string,
  scratch: string,
  /** The run's kept compilations; absent means what the environment names, null means compile. */
  options: {
    cacheRoot?: string | null;
    emitKey?: { key: string; before: Map<string, string> };
  } = {},
) {
  const config = path.join(scratch, 'library.json');
  await writeFile(
    config,
    JSON.stringify({
      extends: path.join(packageRoot, 'tsconfig.json'),
      compilerOptions: {
        declaration: true,
        declarationDir: path.join(staged, 'types'),
        rewriteRelativeImportExtensions: true,
        noEmit: false,
        incremental: false,
        rootDir: packageRoot,
        outDir: staged,
        typeRoots: [
          path.dirname(
            path.dirname(Bun.resolveSync('@types/bun/package.json', packageRoot)),
          ),
        ],
      },
      include: SOURCE_DIRECTORIES.map((directory) =>
        path.join(packageRoot, directory, '**/*.ts'),
      ),
    }),
  );
  const compilerManifest = Bun.resolveSync('typescript/package.json', packageRoot);
  const compiler = path.join(path.dirname(compilerManifest), 'bin/tsc');
  const threadArguments = compilerThreadArguments();
  const cacheRoot =
    options.cacheRoot !== undefined ? options.cacheRoot : libraryBuildCacheRoot();
  const cached = cacheRoot
    ? (options.emitKey ?? (await libraryEmitKey(packageRoot, staged)))
    : null;
  const compile = async () => {
    /*
     * Under single-threaded gate/test runs, cap tsgo's Go GC heap to 2200 MiB (measured: 2046 MiB
     * RSS vs 2555 MiB uncapped) so one library emit fits inside a 3-compiler-place run envelope.
     * Under that cap the collector waits for it (`GOGC=off`), which saves an eighth of the CPU.
     * Production releases never set DEVKIT_COMPILER_THREADS=one and stay uncapped.
     */
    const emitted = await withCompilerSlot(() =>
      runFiniteCommand({
        argv: ['bun', compiler, '-p', config, ...threadArguments],
        cwd: packageRoot,
        environment: ambientEnvironmentWithoutInspector(
          threadArguments.includes('--singleThreaded')
            ? { GOGC: 'off', GOMEMLIMIT: '2200MiB' }
            : {},
        ),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4 * 1024 * 1024 } },
        timeoutMs: 120_000,
      }),
    );
    if (emitted.exitCode !== 0)
      throw new Error(
        `Library emit failed: ${commandText(emitted, 'stdout', { trim: true })}\n${commandText(emitted, 'stderr', { trim: true })}`,
      );
    await rewriteDeclarationExtensions(path.join(staged, 'types'));
  };
  if (cacheRoot && cached)
    await compileLibraryEmitOnce({
      cacheRoot,
      key: cached.key,
      staged,
      before: cached.before,
      compile,
    });
  else await compile();
  // The compiler writes every file 0644; an executable source stays executable.
  const originals: string[] = [];
  for (const directory of SOURCE_DIRECTORIES)
    await visitLibraryFiles(path.join(staged, directory), async (file) => {
      if (file.endsWith('.ts') && !file.endsWith('.d.ts')) originals.push(file);
    });
  await forEachLibraryFile(originals, async (file) =>
    chmod(file.replace(/\.ts$/, '.js'), (await stat(file)).mode & 0o777),
  );
  // The archive executes emitted JavaScript only; no compiler or worker falls back to author TS.
  await forEachLibraryFile(originals, (file) => unlink(file));
}
