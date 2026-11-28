import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ReleaseCommand } from '../../src/contract/command-schema.ts';

/**
 * A command that writes down what it was started with: each named variable (null when absent) and
 * whether its working directory holds a `.env`. The values go to `file` outside the candidate,
 * never to the command's output, which a release log prints. `then` is source run after recording.
 */
export function environmentRecorder(
  file: string,
  names: readonly string[],
  then = '',
): ReleaseCommand {
  return {
    executable: 'bun',
    args: [
      '-e',
      [
        `await Bun.write(${JSON.stringify(file)}, JSON.stringify({`,
        ...names.map(
          (name) =>
            `${JSON.stringify(name)}: process.env[${JSON.stringify(name)}] ?? null,`,
        ),
        "environmentFile: await Bun.file('.env').exists(),",
        '}));',
        then,
      ].join('\n'),
    ],
  };
}

/** The recorded names with their values, and `environmentFile`. */
const RecordedSchema = z.record(z.string(), z.union([z.string(), z.boolean(), z.null()]));

/** What an `environmentRecorder` wrote down. */
export async function readRecordedEnvironment(file: string) {
  return RecordedSchema.parse(JSON.parse(await readFile(file, 'utf8')));
}
