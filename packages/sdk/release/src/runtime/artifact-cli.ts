import { buildRuntimeProgram } from './artifact.ts';

const [entrypoint, root, entry, ...flags] = Bun.argv.slice(2);
const seenFlags = new Set<string>();
for (const flag of flags) {
  if (
    (flag !== '--minify' && flag !== '--no-darwin-native' && flag !== '--splitting') ||
    seenFlags.has(flag)
  )
    throw new Error('Runtime builder arguments refused');
  seenFlags.add(flag);
}
if (!entrypoint || !root || !entry) throw new Error('Runtime builder arguments refused');
await buildRuntimeProgram({
  entrypoint,
  root,
  entry,
  ...(seenFlags.has('--minify') ? { minify: true } : {}),
  ...(seenFlags.has('--splitting') ? { splitting: true } : {}),
  ...(seenFlags.has('--no-darwin-native') ? { targets: ['linux'] } : {}),
});
