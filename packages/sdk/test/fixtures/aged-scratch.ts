import { utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { acquireRunScratch } from '../../src/run-scratch.ts';

const [base, ready] = Bun.argv.slice(2);
if (!base || !ready) throw new Error('aged scratch fixture needs base and ready file');
const scratch = await acquireRunScratch({ prefix: 'aged-child', base });
await writeFile(path.join(scratch.root, 'payload'), 'live-child');
const old = new Date('2000-01-01T00:00:00Z');
await utimes(scratch.root, old, old);
await writeFile(ready, scratch.root);
await Bun.stdin.text();
await scratch.release();
