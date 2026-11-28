import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveRequestedPlan } from '../src/runner/auto-deploy.ts';
import { dispatcherKnowsProductionIdentity } from '../src/transports/repository.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

/** An `ssh` that answers the way a machine without the key answers. */
async function refusingSsh(root: string): Promise<string> {
  const file = path.join(root, 'ssh-refuses');
  await writeFile(
    file,
    '#!/bin/bash\necho "Permission denied (publickey)." >&2\nexit 255\n',
  );
  await chmod(file, 0o755);
  return file;
}

/**
 * The hosted transport exists so that a release needs no access from the
 * operator's machine to production — the runner's key is in production's
 * `authorized_keys`, the operator's need not be. Before the transport was
 * chosen, every mode but `local` read the current runtime over ssh, so the
 * dispatch that would have handed the work to the runner failed first, with a
 * permission error naming exactly the access the mode was chosen to avoid.
 *
 * Seen at a consumer: a machine whose transit to production had been dead for a
 * day watched `--direct` fail as it should, and `--actions` fail identically.
 * The fallback was unavailable for the same reason as the path it replaces.
 */
describe('the hosted transport does not need the access it replaces', () => {
  test('a dispatch resolves its plan on a machine production refuses', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: false });

    const resolved = await resolveRequestedPlan(
      host.config,
      { mode: 'actions', forceFull: false, dirty: false },
      { ssh: await refusingSsh(host.root) },
    );

    expect(resolved.targetSha).toMatch(/^[0-9a-f]{40}$/u);
    expect(resolved.plan.kind).not.toBe('no-op');
  });

  /*
   * The control, and the reason this is a fork rather than a removal: `direct`
   * deploys production from here, so being unable to reach it is a real refusal
   * and has to stay one. A test that only proved `actions` passes would also
   * pass if the read had been deleted outright.
   */
  test('a direct deploy still refuses when production cannot be reached', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: false });

    await expect(
      resolveRequestedPlan(
        host.config,
        { mode: 'direct', forceFull: false, dirty: false },
        { ssh: await refusingSsh(host.root) },
      ),
    ).rejects.toThrow(/Production release identity is unavailable/u);
  });

  /*
   * One predicate answers for two callers — the read above and the assertion
   * that holds production to a locally derived plan. A dispatcher that never
   * read production has no such plan to hold it to, and stating that twice is
   * how the two would drift apart.
   */
  test('every mode says whether this machine holds production identity', () => {
    expect(dispatcherKnowsProductionIdentity('actions')).toBe(false);
    expect(dispatcherKnowsProductionIdentity('direct')).toBe(true);
    expect(dispatcherKnowsProductionIdentity('dispatched')).toBe(true);
    expect(dispatcherKnowsProductionIdentity('local')).toBe(true);
  });
});
