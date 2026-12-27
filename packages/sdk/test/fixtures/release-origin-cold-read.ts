import { readFile } from 'node:fs/promises';
import { readReleaseOrigin } from '../../src/release-origin-read.ts';

const originRoot = Bun.argv[2];
const publicKeyFile = Bun.argv[3];
const version = Bun.argv[4];
if (!originRoot || !publicKeyFile)
  throw new Error('Expected isolated origin and trust key');
console.log(
  JSON.stringify(
    await readReleaseOrigin({
      originRoot,
      publicKeyPem: await readFile(publicKeyFile, 'utf8'),
      ...(version ? { version } : {}),
    }),
  ),
);
