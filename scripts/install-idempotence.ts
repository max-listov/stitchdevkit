import path from 'node:path';
import { commandText, requireExitZero, runFiniteCommand } from 'stitchdevkit';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';

/**
 * Installing must not change a single tracked file.
 *
 * The packer refuses to build a release from a dirty tree, and CI installs
 * dependencies before it packs. Anything the install touches therefore blocks
 * the release — but only on a machine that runs the install, which in practice
 * means only CI, only at the end, only after the tag is already pushed.
 *
 * The check is a delta rather than "the tree is clean": during development the
 * tree is dirty by definition, and a gate that demanded otherwise would be
 * unusable. What matters is that the install itself changed nothing.
 *
 * Known instance: Bun marks every declared `bin` executable. A bin committed
 * with mode 644 turns a clean checkout dirty the moment dependencies land.
 */
async function trackedStatus(root: string): Promise<Map<string, string>> {
  const output = await runFiniteCommand({
    argv: ['git', 'status', '--porcelain', '--untracked-files=no', '-z'],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16 * 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  const entries = new Map<string, string>();
  for (const record of commandText(output, 'stdout', { trim: true }).split('\0')) {
    if (record.length < 4) continue;
    entries.set(record.slice(3), record.slice(0, 2));
  }
  return entries;
}

const root = path.resolve(import.meta.dir, '..');
const before = await trackedStatus(root);
requireExitZero(
  await runFiniteCommand({
    argv: ['bun', 'install', '--frozen-lockfile'],
    cwd: root,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4 * 1024 * 1024 } },
    timeoutMs: 10 * 60_000,
  }),
  'bun install --frozen-lockfile',
);
const after = await trackedStatus(root);

const changed = [...after]
  .filter(([file, state]) => before.get(file) !== state)
  .map(([file]) => file)
  .sort();

if (changed.length > 0) {
  console.error(
    [
      'Installing dependencies changed tracked files, which will block the release:',
      ...changed.map((file) => `  ${file}`),
      '',
      'The packer builds only from a clean tree, so this fails in CI after the tag',
      'is pushed. Commit the file as the install leaves it — a declared bin, for',
      'example, belongs in the index with mode 755.',
    ].join('\n'),
  );
  process.exit(1);
}

console.log(`✓ install changed no tracked file (${after.size} already modified locally)`);
