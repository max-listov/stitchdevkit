#!/usr/bin/env -S bun --no-env-file
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from './command.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import { programNameOf } from './process-names.ts';
import { withSharedUmask } from './shared-umask.ts';
import {
  describeVendoredArchive,
  inspectVendoredArchives,
  type ReleaseSource,
  updateVendoredArchives,
} from './vendored-archives.ts';

const USAGE = 'Usage: devkit vendored [project-root] [--update] [--no-install] [--json]';
const INSTALL_TIMEOUT_MS = 300_000;
const INSTALL_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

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

function resolveBunExecutable(): string {
  const base = programNameOf(process.execPath);
  return base === 'bun' || base === 'bun.exe' ? process.execPath : 'bun';
}

async function runBunInstallIn(directory: string): Promise<void> {
  const outcome = await withSharedUmask(() =>
    runFiniteCommand({
      argv: [resolveBunExecutable(), 'install'],
      cwd: directory,
      environment: ambientEnvironmentWithoutInspector({ NO_COLOR: '1' }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: INSTALL_OUTPUT_MAX_BYTES } },
      timeoutMs: INSTALL_TIMEOUT_MS,
    }),
  );
  requireExitZero(outcome, `bun install (${directory})`);
}

/** Run `devkit vendored` and return exit code 0 when all vendored archives are current. */
export async function runVendoredCli(
  args: readonly string[],
  output: {
    stdout?: (line: string) => void;
    source?: ReleaseSource;
    runInstall?: (directory: string) => Promise<void>;
  } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  if (args.includes('--help') || args.includes('-h')) {
    stdout(USAGE);
    return 0;
  }
  const update = args.includes('--update');
  const noInstall = args.includes('--no-install');
  const json = args.includes('--json');
  const positional = args.filter(
    (argument) =>
      argument !== '--update' && argument !== '--no-install' && argument !== '--json',
  );
  if (positional.length > 1 || positional.some((argument) => argument.startsWith('--')))
    throw new Error(USAGE);
  const root = positional[0] ?? '.';
  const resolvedRoot = path.resolve(root);

  const movedUpdates: Array<{
    name: string;
    from: string;
    to: string;
    manifests: string[];
  }> = [];
  if (update) {
    const updates = await updateVendoredArchives({
      root,
      ...(output.source === undefined ? {} : { source: output.source }),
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
    if (updates.length > 0) {
      const changedManifests = [
        ...new Set(
          updates.flatMap((entry) =>
            entry.manifests.map((manifest) => path.resolve(resolvedRoot, manifest)),
          ),
        ),
      ];
      if (noInstall) {
        if (!json) stdout('then: bun install');
      } else if (changedManifests.length > 0) {
        const { roots } = await resolveConsumerInstallRoots(
          resolvedRoot,
          changedManifests,
        );
        const install = output.runInstall ?? runBunInstallIn;
        for (const installRoot of [...new Set(roots)].sort()) {
          await install(installRoot);
          if (!json) {
            const rel = path.relative(resolvedRoot, installRoot);
            stdout(`✓ bun install${rel ? ` (${rel})` : ''}`);
          }
        }
      }
    }
  }
  const reports = await inspectVendoredArchives({
    root,
    ...(output.source === undefined ? {} : { source: output.source }),
  });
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
