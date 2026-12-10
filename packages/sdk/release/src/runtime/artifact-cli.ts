import { buildRuntimeProgram } from './artifact.ts';

const [entrypoint, root, entry, flag, extra] = Bun.argv.slice(2);
if (
  !entrypoint ||
  !root ||
  !entry ||
  extra ||
  (flag !== undefined && flag !== '--minify')
)
  throw new Error('Runtime builder arguments refused');
await buildRuntimeProgram({
  entrypoint,
  root,
  entry,
  ...(flag === '--minify' ? { minify: true } : {}),
});
