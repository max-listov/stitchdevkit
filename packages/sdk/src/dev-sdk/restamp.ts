import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from '../command.ts';

const COMMAND_TIMEOUT_MS = 300_000;
const OUTPUT_LIMIT = 1024 * 1024;

async function run(argv: readonly [string, ...string[]], cwd: string, label: string) {
  requireExitZero(
    await runFiniteCommand({
      argv,
      cwd,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: COMMAND_TIMEOUT_MS,
    }),
    label,
  );
}

/**
 * The archive at `archive` packed again under `version`, every other byte of its manifest and every
 * file as they were: a dev build of a library is told apart from its release by the version a
 * consumer's lockfile and `devkit preview` show (`formatDevSdkVersion`). The archive is unpacked and
 * packed in `stageDir`, without the package's scripts, and the path of the new archive is returned.
 */
export async function restampArchiveVersion(input: {
  readonly archive: string;
  readonly version: string;
  readonly stageDir: string;
}): Promise<string> {
  const unpacked = path.join(input.stageDir, 'restamp-unpacked');
  const repacked = path.join(input.stageDir, 'restamp-packed');
  await mkdir(unpacked, { recursive: true });
  await mkdir(repacked, { recursive: true });
  await run(
    ['tar', '-xzf', path.resolve(input.archive), '-C', unpacked],
    input.stageDir,
    `unpack ${input.archive}`,
  );
  const packageRoot = path.join(unpacked, 'package');
  const manifestFile = path.join(packageRoot, 'package.json');
  const manifest = z
    .looseObject({ version: z.string() })
    .parse(JSON.parse(await readFile(manifestFile, 'utf8')));
  await writeFile(
    manifestFile,
    `${JSON.stringify({ ...manifest, version: input.version }, null, 2)}\n`,
  );
  await run(
    [
      process.execPath,
      'pm',
      'pack',
      '--ignore-scripts',
      '--quiet',
      '--destination',
      repacked,
    ],
    packageRoot,
    'bun pm pack',
  );
  const archives = (await readdir(repacked)).filter((entry) => entry.endsWith('.tgz'));
  if (archives.length !== 1)
    throw new Error(
      `dev-sdk-restamp-ambiguous: bun pm pack left ${archives.length} archives`,
    );
  return path.join(repacked, archives[0] ?? '');
}
