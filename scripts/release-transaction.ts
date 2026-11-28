#!/usr/bin/env bun
import { randomUUID } from 'node:crypto';
import { defaultPublicationRoot } from 'stitchdevkit/release';
import { abandonReleaseTransaction } from './release-transaction/abandon.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';
import { runReleaseTransactionProcess } from './release-transaction/process.ts';

/*
 * `abandon [<version>]`: the sealed version by default; an attempt of an earlier version that the
 * profile no longer names is set aside by naming it. Its publication run is closed with it.
 */
if ((Bun.argv.length === 3 || Bun.argv.length === 4) && Bun.argv[2] === 'abandon') {
  const profile = await readOwnerProfile();
  const version = Bun.argv[3] ?? profile.version;
  console.log(
    JSON.stringify(
      await abandonReleaseTransaction({
        stateRoot: profile.stateRoot,
        version,
        suffix: randomUUID().slice(0, 8),
        publication: {
          root: defaultPublicationRoot(),
          reason: `attempt of ${version} set aside by the operator before it published`,
        },
      }),
      null,
      2,
    ),
  );
  process.exit(0);
}

const stopAfterGates = Bun.argv.length === 3 && Bun.argv[2] === 'gates-only';
if (Bun.argv.length !== 2 && !stopAfterGates) {
  console.error('Usage: bun run release:publish [abandon [<version>] | gates-only]');
  process.exit(2);
}

process.exitCode = await runReleaseTransactionProcess({ stopAfterGates });
