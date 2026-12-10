#!/usr/bin/env -S bun --no-env-file
import { z } from 'zod';
import {
  describeVendoredArchive,
  inspectVendoredArchives,
  updateVendoredArchives,
} from './vendored-archives.ts';

const USAGE = 'Usage: devkit vendored [project-root] [--update] [--json]';

export const DevkitVendoredOutputSchema = z.strictObject({
  schema: z.literal('devkit-vendored/v1'),
  root: z.string().min(1),
  updated: z.boolean(),
  allCurrent: z.boolean(),
  updates: z.array(
    z.strictObject({
      name: z.string().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
      manifests: z.array(z.string()),
    }),
  ),
  reports: z.array(
    z.strictObject({
      name: z.string().min(1),
      archive: z.string().min(1),
      status: z.string().min(1),
      description: z.string().min(1),
    }),
  ),
});
export type DevkitVendoredOutput = z.infer<typeof DevkitVendoredOutputSchema>;

/** Run `devkit vendored` and return exit code 0 when all vendored archives are current. */
export async function runVendoredCli(
  args: readonly string[],
  output: { stdout?: (line: string) => void } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  if (args.includes('--help') || args.includes('-h')) {
    stdout(USAGE);
    return 0;
  }
  const update = args.includes('--update');
  const json = args.includes('--json');
  const positional = args.filter(
    (argument) => argument !== '--update' && argument !== '--json',
  );
  if (positional.length > 1 || positional.some((argument) => argument.startsWith('--')))
    throw new Error(USAGE);
  const root = positional[0] ?? '.';

  const movedUpdates: Array<{
    name: string;
    from: string;
    to: string;
    manifests: string[];
  }> = [];
  if (update) {
    const updates = await updateVendoredArchives({
      root,
      onMoved: (moved) => {
        movedUpdates.push({
          name: moved.name,
          from: moved.from,
          to: moved.to,
          manifests: [...moved.manifests],
        });
        if (!json) {
          stdout(
            `✓ ${moved.name} ${moved.from} → ${moved.to}${moved.manifests.length > 0 ? ` (${moved.manifests.join(', ')})` : ''}`,
          );
        }
      },
    });
    if (!json && updates.length > 0) stdout('then: bun install');
  }
  const reports = await inspectVendoredArchives({ root });
  const allCurrent = reports.every((report) => report.state.status === 'current');
  if (json) {
    stdout(
      JSON.stringify(
        DevkitVendoredOutputSchema.parse({
          schema: 'devkit-vendored/v1',
          root,
          updated: update,
          allCurrent,
          updates: movedUpdates,
          reports: reports.map((report) => ({
            name: report.archive.name,
            archive: report.archive.directory,
            status: report.state.status,
            description: describeVendoredArchive(report),
          })),
        }),
        null,
        2,
      ),
    );
  } else {
    for (const report of reports) stdout(describeVendoredArchive(report));
  }
  /* Behind, missing or from no release: something is left to do, and a script must be able to see it. */
  return allCurrent ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await runVendoredCli(Bun.argv.slice(2)));
}
