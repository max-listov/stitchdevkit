#!/usr/bin/env bun

import { productionMirrorDependencies, runOwnerMirror } from './release-mirror-run.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';

/**
 * `sudo bun run release:mirror`: publish the verified release of the sealed owner
 * profile to the forge mirror. The profile is the installed one; nothing here takes
 * a path, a version or a remote from the caller.
 */
const profile = await readOwnerProfile();
const outcome = await runOwnerMirror(profile, productionMirrorDependencies(profile));
if (outcome.status === 'mirror-pending') {
  console.error(JSON.stringify(outcome));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(outcome));
}
