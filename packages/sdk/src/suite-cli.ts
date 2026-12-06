#!/usr/bin/env -S bun --no-env-file

import { verifyDevKitSuite } from './suite.ts';

const [command, manifestPath, ...rest] = Bun.argv.slice(2);
if (command !== 'verify' || !manifestPath || rest.length > 0) {
  throw new Error('Usage: stitchdevkit-suite verify <suite-manifest-path>');
}

console.log(JSON.stringify(await verifyDevKitSuite(manifestPath), null, 2));
