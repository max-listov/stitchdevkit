#!/usr/bin/env bun
import { runCanonicalRelease } from './release-transaction/engine.ts';
import { runInternalReleaseOperator } from './release-transaction/operator.ts';
import {
  readOwnerProfile,
  readReleaseOperatorState,
} from './release-transaction/owner-profile.ts';

if (import.meta.main) {
  if (process.getuid?.() !== 0) throw new Error('release-operator-requires-root');
  if (Bun.argv.length !== 4)
    throw new Error(
      'Usage: stitchdevkit-release-operator <start|retry|resume> <profile-revision>',
    );
  const outcome = await runInternalReleaseOperator(
    {
      action: Bun.argv[2],
      'profile-revision': Bun.argv[3],
    },
    {
      profile: () => readOwnerProfile(),
      state: readReleaseOperatorState,
      run: runCanonicalRelease,
    },
  );
  console.log(JSON.stringify(outcome));
  process.exit(outcome.status === 'release-verified' ? 0 : 1);
}
