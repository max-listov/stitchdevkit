/*
 * Builds a recovery-shaped program in its own process: the entry lives in a historical source
 * boundary with its own StitchKit, and imports a launcher module that resolves the checkout's.
 * Usage: bun historical-stitchkit-build.ts <boundary> <out-root>
 */
import path from 'node:path';
import { buildRuntimeProgram } from '../../src/runtime/artifact.ts';

const [boundary = '', root = ''] = Bun.argv.slice(2);
await buildRuntimeProgram({
  entrypoint: path.join(boundary, 'entry.ts'),
  root,
  entry: 'program.js',
});
