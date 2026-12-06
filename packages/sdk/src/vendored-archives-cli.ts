#!/usr/bin/env -S bun --no-env-file
import {
  describeVendoredArchive,
  inspectVendoredArchives,
  updateVendoredArchives,
} from './vendored-archives.ts';

const USAGE = 'Usage: devkit-vendored [project-root] [--update]';
const args = Bun.argv.slice(2);
const update = args.includes('--update');
const positional = args.filter((argument) => argument !== '--update');
if (positional.length > 1 || positional.some((argument) => argument.startsWith('--')))
  throw new Error(USAGE);
const root = positional[0] ?? '.';

if (update) {
  const updates = await updateVendoredArchives({
    root,
    onMoved: (moved) =>
      console.log(
        `✓ ${moved.name} ${moved.from} → ${moved.to}${moved.manifests.length > 0 ? ` (${moved.manifests.join(', ')})` : ''}`,
      ),
  });
  if (updates.length > 0) console.log('then: bun install');
}
const reports = await inspectVendoredArchives({ root });
for (const report of reports) console.log(describeVendoredArchive(report));
/* Behind, missing or from no release: something is left to do, and a script must be able to see it. */
process.exit(reports.every((report) => report.state.status === 'current') ? 0 : 1);
