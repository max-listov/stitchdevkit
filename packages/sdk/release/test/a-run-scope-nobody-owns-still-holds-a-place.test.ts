import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_RUN_ENVELOPE_FILE, nodeRunAdmission } from '../src/node/run-policy.ts';
import { admitRun } from '../src/run/admission.ts';
import { liveRunScopes } from '../src/run/scope-census.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();

const SLICE = 'dev-workload.slice';
const SLICE_PATH = 'dev.slice/dev-workload.slice';
const LEAKED = 'devkit-run-aaaaaaaaaaaa.scope';
const FINISHED = 'devkit-run-bbbbbbbbbbbb.scope';
const OWN = 'devkit-run-cccccccccccc.scope';

/*
 * Eight run scopes lived two to three days on a shared node, each held open by
 * a process supervisor its gate had started, while `concurrentRuns` read 1
 * against a registry that had no entry for any of them: the registry counts the
 * runs that registered, and a run killed by a signal nothing catches is the one
 * that did not give its place back. The kernel's own account of what is alive
 * is the cgroup, so the count looks there.
 */
async function hierarchy(
  scopes: Record<string, string | 'unreadable'>,
  extra: readonly string[] = [],
): Promise<string> {
  const root = await tempRoot('cgroup-census-');
  const slice = path.join(root, SLICE_PATH);
  await mkdir(slice, { recursive: true });
  for (const [name, events] of Object.entries(scopes)) {
    const directory = path.join(slice, name);
    await mkdir(directory);
    if (events === 'unreadable') await mkdir(path.join(directory, 'cgroup.events'));
    else await writeFile(path.join(directory, 'cgroup.events'), events);
  }
  for (const name of extra) await mkdir(path.join(slice, name));
  return root;
}

const POPULATED = 'populated 1\nfrozen 0\n';
const EMPTY = 'populated 0\nfrozen 0\n';

describe('the run scopes that are alive in a slice', () => {
  test('a populated scope is live, an empty one is not, and units that are not run scopes are not counted', async () => {
    const cgroupRoot = await hierarchy({ [LEAKED]: POPULATED, [FINISHED]: EMPTY }, [
      'tenant.service',
      'devkit-workload-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.scope',
    ]);
    expect(await liveRunScopes({ slice: SLICE, cgroupRoot })).toEqual([LEAKED]);
  });

  test('the scope this process lives in is its own run and not another', async () => {
    const cgroupRoot = await hierarchy({ [LEAKED]: POPULATED, [OWN]: POPULATED });
    expect(
      await liveRunScopes({ slice: SLICE, cgroupRoot, own: `/${SLICE_PATH}/${OWN}` }),
    ).toEqual([LEAKED]);
    /* The control: without the own cgroup both are counted, so the exclusion above is the argument's doing. */
    expect(await liveRunScopes({ slice: SLICE, cgroupRoot })).toEqual([LEAKED, OWN]);
  });

  test('a slice that is not there has no scopes', async () => {
    const cgroupRoot = await tempRoot('cgroup-census-empty-');
    expect(await liveRunScopes({ slice: SLICE, cgroupRoot })).toEqual([]);
  });

  test('a scope whose state cannot be read is not counted as gone', async () => {
    const cgroupRoot = await hierarchy({ [LEAKED]: 'unreadable' });
    await expect(liveRunScopes({ slice: SLICE, cgroupRoot })).rejects.toThrow();
  });
});

describe('admission counts the scopes that are alive, not only the runs that registered', () => {
  async function stateRoot() {
    return tempRoot('run-admission-scopes-');
  }

  test('a live scope holds the only place of a node that admits one run, and the refusal names the way out', async () => {
    const outcome = await admitRun({
      stateRoot: await stateRoot(),
      concurrentRuns: 1,
      label: 'gates',
      liveScopes: [LEAKED],
    });
    expect(outcome).toMatchObject({ status: 'refused', reason: 'run-admission-full' });
    if (outcome.status !== 'refused') throw new Error('expected a refusal');
    expect(outcome.detail).toContain(LEAKED);
    expect(outcome.detail).toContain(`systemctl stop ${LEAKED}`);
    // Named where it is freed, not twice.
    expect(outcome.detail.split(LEAKED).length - 1).toBe(2);
  });

  test('no live scope leaves the place free: the same call is admitted', async () => {
    const outcome = await admitRun({
      stateRoot: await stateRoot(),
      concurrentRuns: 1,
      label: 'gates',
      liveScopes: [],
    });
    expect(outcome.status).toBe('admitted');
    if (outcome.status === 'admitted') await outcome.release();
  });

  test('a run that is both registered and in a scope is one run, not two', async () => {
    const root = await stateRoot();
    const first = await admitRun({ stateRoot: root, concurrentRuns: 2, label: 'first' });
    expect(first.status).toBe('admitted');
    /* One living registration and one live scope: the registered run is the one in the scope. */
    const second = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'second',
      liveScopes: [LEAKED],
    });
    expect(second.status).toBe('admitted');
    if (first.status === 'admitted') await first.release();
    if (second.status === 'admitted') await second.release();
  });

  test('two live scopes fill two places however few runs registered', async () => {
    const outcome = await admitRun({
      stateRoot: await stateRoot(),
      concurrentRuns: 2,
      label: 'gates',
      liveScopes: [LEAKED, FINISHED],
    });
    expect(outcome).toMatchObject({ status: 'refused', reason: 'run-admission-full' });
  });
});

describe("the node's own admission looks at the slice its policy names", () => {
  const envelope = {
    budget: { memoryMb: 1_024, cpuPercent: 100, scratchMb: 512 },
    concurrentRuns: 1,
  };

  async function nodeWithSlice(): Promise<string> {
    const stateRoot = await tempRoot('run-admission-node-state-');
    const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
    await writeFile(
      path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: { ...envelope, placement: { manager: 'system', slice: SLICE } },
      }),
    );
    return profileFile;
  }

  test('a leaked scope in the declared slice refuses the run, and the same node admits once the scope is empty', async () => {
    const profileFile = await nodeWithSlice();
    const leaked = await hierarchy({ [LEAKED]: POPULATED });
    expect(
      await nodeRunAdmission({
        label: 'gates',
        profileFile,
        cgroupRoot: leaked,
        ownCgroup: null,
      }),
    ).toMatchObject({ status: 'refused', reason: 'run-admission-full' });

    const stopped = await hierarchy({ [LEAKED]: EMPTY });
    const admitted = await nodeRunAdmission({
      label: 'gates',
      profileFile,
      cgroupRoot: stopped,
      ownCgroup: null,
    });
    expect(admitted?.status).toBe('admitted');
    if (admitted?.status === 'admitted') await admitted.release();
  });

  test('the scope the run itself is in does not count against it', async () => {
    const profileFile = await nodeWithSlice();
    const own = await hierarchy({ [OWN]: POPULATED });
    const admitted = await nodeRunAdmission({
      label: 'gates',
      profileFile,
      cgroupRoot: own,
      ownCgroup: `/${SLICE_PATH}/${OWN}`,
    });
    expect(admitted?.status).toBe('admitted');
    if (admitted?.status === 'admitted') await admitted.release();
  });
});
