import { buildRuntimeProgram } from './artifact.ts';

const [entrypoint, root, entry, extra] = Bun.argv.slice(2);
if (!entrypoint || !root || !entry || extra)
  throw new Error('Runtime builder arguments refused');
await buildRuntimeProgram({ entrypoint, root, entry });
