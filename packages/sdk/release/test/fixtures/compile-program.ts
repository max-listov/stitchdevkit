import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';

const buildFolders = temporaryRoots({ lifetime: 'file', outsideRunner: 'caller-owns' });

/**
 * One program from its source, with the `bun build --compile` a person would type. Bun writes its
 * half-made file into the working directory, so every build has a folder of its own there: one that
 * is stopped leaves nothing in the repository.
 */
export async function compileProgram(input: {
  readonly entry: string;
  readonly outfile: string;
  readonly flags?: readonly string[];
  readonly timeoutMs?: number;
}): Promise<void> {
  const { entry, outfile, flags = [], timeoutMs = 120_000 } = input;
  const built = await runProcess(
    // compiles-in: a temporary folder of the test run, made for this build.
    [process.execPath, 'build', '--compile', ...flags, entry, '--outfile', outfile],
    await buildFolders('compile-program-'),
    { timeoutMs },
  );
  if (built.exitCode !== 0 || built.stderr !== '')
    throw new Error(
      `${path.basename(entry)} was not compiled (exit ${built.exitCode}): ${built.stderr}\n${built.stdout}`,
    );
}
