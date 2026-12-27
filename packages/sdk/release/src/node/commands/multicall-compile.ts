import path from 'node:path';
import { buildBunProgram } from 'stitchkit/service-host';

/**
 * Compiles one executable: `bun node/commands/multicall-compile.ts <entrypoint> <outfile> [system]`, where the
 * system is one of `SYSTEMS` and the one this runs on when it is left out. A node compiles its own program with it, and
 * a release the program a person installs, for every system on one machine.
 *
 * Bytecode, because every command is a start of this binary and the start was the cost:
 * measured on a development node, 2026-09-29, an empty ledger read spent 0.47 s of CPU
 * parsing the bundle and loading all eighteen commands for one of them. With the commands
 * loaded on demand and the bundle shipped as bytecode the same read costs 0.03 s.
 * Split, so a start reads the code of its own command and not of all of them.
 *
 * The builder keeps the program from reading the `.env` and `bunfig.toml` of the directory it starts in: a
 * command here supervises its caller's children, and the secrets of a project must not reach them.
 * It runs as its own process because a program cannot be compiled from inside a compiled one.
 */
const SYSTEMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'] as const;

const [entrypoint, outfile, asked, extra] = Bun.argv.slice(2);
if (!entrypoint || !outfile || extra) throw new Error('Compiler arguments refused');
const here = `${process.platform}-${process.arch}`;
const named = asked ?? here;
const system = SYSTEMS.find((name) => name === named);
if (system === undefined) throw new Error(`Unsupported system: ${named}`);
await buildBunProgram({
  entry: path.resolve(entrypoint),
  outputPath: path.resolve(outfile),
  /* Bun has its own runtime at hand and takes the one of another system from npm. */
  ...(named === here ? {} : { target: `bun-${system}` }),
  bytecode: true,
  splitting: true,
  /*
   * `devkit installable` is a publisher's tool, run from the installation of the project it seals; the
   * executable refuses it before this import. It is the one command that needs `stitchkit/products`, and
   * a node must not fail to compile over a module none of its commands load.
   */
  external: ['*/installable-release/cli.ts', '*/installable-release/cli.js'],
});
