import { darwinEmbeddedNativePackaging } from '../../../../src/darwin-native-packaging.ts';

/**
 * Compiles one executable: `bun node/commands/multicall-compile.ts <entrypoint> <outfile>`.
 *
 * Bytecode, because every command is a start of this binary and the start was the cost:
 * measured on a development node, 2026-09-29, an empty ledger read spent 0.47 s of CPU
 * parsing the bundle and loading all eighteen commands for one of them. With the commands
 * loaded on demand and the bundle shipped as bytecode the same read costs 0.03 s. ESM,
 * because bytecode of a bundle with a top-level `await` is refused in any other format.
 *
 * On macOS the executable embeds the Darwin addon of its own architecture; a plain
 * `bun build --compile` carries none, and the process-identity backend is then unavailable.
 * It runs as its own process because the packaging leaf must run unbundled, at build time.
 */
const [entrypoint, outfile, extra] = Bun.argv.slice(2);
if (!entrypoint || !outfile || extra) throw new Error('Compiler arguments refused');
const plugins: Bun.BunPlugin[] = [];
if (process.platform === 'darwin') {
  if (process.arch !== 'arm64' && process.arch !== 'x64')
    throw new Error(`Unsupported Darwin architecture: ${process.arch}`);
  plugins.push(darwinEmbeddedNativePackaging({ architecture: process.arch }).plugin);
}
const result = await Bun.build({
  entrypoints: [entrypoint],
  /*
   * Host multicall commands (`devkit run`, `node-*`, `apps`) supervise callers and read node state;
   * autoloading a project's `<cwd>/.env` or `bunfig.toml` leaks application secrets and `NODE_ENV`
   * into supervised child commands even when the caller cleared them.
   */
  compile: { outfile, autoloadDotenv: false, autoloadBunfig: false },
  bytecode: true,
  format: 'esm',
  plugins,
  /*
   * `devkit installable` is a publisher's tool, run from the installation of the project it seals; the
   * executable refuses it before this import. It is the one command that needs `stitchkit/products`, and
   * a node must not fail to compile over a module none of its commands load.
   */
  external: ['*/installable-release/cli.ts', '*/installable-release/cli.js'],
});
if (!result.success) throw new AggregateError(result.logs, 'Executable build failed');
