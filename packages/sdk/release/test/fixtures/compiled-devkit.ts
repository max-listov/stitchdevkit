import { createHash } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { preparedTreeDigest } from '../../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { cachedCompilation } from './compiled-binary.ts';
import { sourceDigest } from './source-digest.ts';

const SDK_SRC_ROOT = path.resolve(import.meta.dir, '../../..');
const DEVKIT_CLI_ENTRY = path.resolve(import.meta.dir, '../../src/devkit-cli.ts');

async function devkitBinaryName(): Promise<string> {
  const tree = await preparedTreeDigest(SDK_SRC_ROOT);
  if (tree !== null) {
    const digest = createHash('sha256')
      .update(
        ['devkit-cli', tree, Bun.version, process.platform, process.arch].join('\0'),
      )
      .digest('hex')
      .slice(0, 16);
    return `devkit-cli-${digest}`;
  }
  const digest = await sourceDigest(path.resolve(import.meta.dir, '../../src'));
  return `devkit-cli-${digest}`;
}

/** The `devkit` a machine has installed: one compiled program, without the packages of a project. */
export async function buildCompiledDevkitBinary(destination: string): Promise<void> {
  await cachedCompilation({
    name: await devkitBinaryName(),
    destination,
    compileInto: async (staged) => {
      const compiled = await runProcess(
        [process.execPath, 'build', '--compile', DEVKIT_CLI_ENTRY, '--outfile', staged],
        SDK_SRC_ROOT,
        { timeoutMs: 180_000 },
      );
      if (compiled.exitCode !== 0) {
        throw new Error(
          `bun build --compile devkit failed (${compiled.exitCode}):\n${compiled.stderr}\n${compiled.stdout}`,
        );
      }
      await chmod(staged, 0o755);
    },
  });
}
