import { expect } from 'bun:test';
import { readFile, readlink, stat } from 'node:fs/promises';
import { observeProcessInstance } from 'stitchkit/process';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { canonicalDigest } from '../../src/index.ts';
import {
  assertPm2PredecessorResourcesReleased,
  assertPm2PredecessorResourcesStillReleased,
  capturePm2PredecessorResources,
} from '../src/adapters/pm2-predecessor-resources.ts';
import {
  type Pm2PredecessorResources,
  ResourceProcessSchema,
} from '../src/adapters/pm2-resource-contract.ts';
import { liveResourceForest } from '../src/adapters/pm2-resource-processes.ts';
import { assertResourceScopeIdentity } from '../src/adapters/pm2-resource-scope.ts';
import {
  type Readers,
  resourceContractFixture,
} from './fixtures/pm2-resource-contract.ts';

linuxTest(
  'recomputed checksums cannot admit foreign topology, epochs, groups or overlapping ownership',
  async () => {
    const f = await resourceContractFixture();
    expect(f.proof.groups).toHaveLength(2);
    for (const [reason, change] of [
      [
        'Root topology',
        {
          topology: f.records.map((r) =>
            r.pid === f.pid ? { ...r, processGroupId: f.pid - 1 } : r,
          ),
        },
      ],
      [
        'ancestry',
        {
          topology: f.records.map((r) =>
            r.pid === f.pid + 1 ? { ...r, parentPid: f.pid + 10 } : r,
          ),
        },
      ],
      [
        'group inventory',
        {
          topology: f.records.map((r) =>
            r.pid === f.pid + 2 ? { ...r, sessionId: f.pid + 2 } : r,
          ),
        },
      ],
      ['overlap', { foreignMembers: [f.member(f.pid + 1, '101')] }],
      [
        'exact live leader',
        {
          groups: [
            ...f.content.groups,
            { processGroupId: f.pid + 3, sessionId: f.pid + 3 },
          ],
        },
      ],
      [
        'parent lifetime',
        {
          leader: f.member(f.pid, '1000'),
          members: [f.member(f.pid, '1000'), ...f.proof.members.slice(1)],
          topology: f.records.map((r) =>
            r.pid === f.pid ? { ...r, startId: '1000' } : r,
          ),
        },
      ],
    ] satisfies [string, Partial<Pm2PredecessorResources>][]) {
      expect(() => f.seal({ ...f.content, ...change })).toThrow(reason);
    }
    expect(
      f.seal({
        ...f.content,
        topology: f.records.map((r) => ({ ...r, command: 'renamed' })),
      }).members,
    ).toEqual(f.proof.members);
    expect(() =>
      liveResourceForest(
        [
          ...f.records,
          { ...ResourceProcessSchema.parse(f.records[2]), pid: f.pid + 4, parentPid: 1 },
        ],
        f.pid,
      ),
    ).toThrow('foreign-group-member');
    expect(() =>
      liveResourceForest(
        f.records.map((r) => (r.pid === f.pid + 1 ? { ...r, sessionId: f.pid } : r)),
        f.pid,
      ),
    ).toThrow('group-ancestry-unproven');
  },
);

linuxTest(
  'only an owner-bound zero point permits later births; atomic restart admits one exact successor',
  async () => {
    const f = await resourceContractFixture();
    const owner = canonicalDigest({ attempt: 'owner' });
    const closure = await assertPm2PredecessorResourcesReleased(
      f.proof,
      f.readers,
      owner,
    );
    expect(closure.scopeUnknownRemaining).toBe(0);
    await assertPm2PredecessorResourcesStillReleased(f.proof, closure, owner, {
      ...f.readers,
      scopeSnapshot: async () => {
        throw Error('Must retain original zero point');
      },
    });
    await expect(
      assertPm2PredecessorResourcesStillReleased(
        f.proof,
        closure,
        canonicalDigest({ attempt: 'other' }),
        f.readers,
      ),
    ).rejects.toThrow('closure-owner-mismatch');
    await expect(
      assertPm2PredecessorResourcesStillReleased(
        f.proof,
        { ...closure, digest: 'f'.repeat(64) },
        owner,
        f.readers,
      ),
    ).rejects.toThrow('checksum');
    const successor = f.member(f.pid + 3, '103');
    const record = {
      ...ResourceProcessSchema.parse(f.records[0]),
      pid: successor.pid,
      startId: successor.instance.startId,
    };
    const restart: Readers = {
      ...f.readers,
      probe: async (pid) =>
        pid === successor.pid
          ? { identity: 'matched', liveness: 'alive' }
          : { identity: 'pid-gone', liveness: 'gone' },
      scopeSnapshot: async () => ({
        identity: f.proof.scope,
        records: [record],
        listedPids: [record.pid],
      }),
    };
    expect(
      (await assertPm2PredecessorResourcesReleased(f.proof, restart, owner, successor))
        .admittedSuccessors,
    ).toEqual([successor]);
    await expect(
      assertPm2PredecessorResourcesReleased(f.proof, restart, owner),
    ).rejects.toThrow('cgroup-unknown-member');
    const unknown = { ...record, pid: f.pid + 4, parentPid: successor.pid };
    await expect(
      assertPm2PredecessorResourcesReleased(
        f.proof,
        {
          ...restart,
          scopeSnapshot: async () => ({
            identity: f.proof.scope,
            records: [record, unknown],
            listedPids: [record.pid, unknown.pid],
          }),
        },
        owner,
        successor,
      ),
      /* The refusal names the process that was born in the scope, and one listed and already gone. */
    ).rejects.toThrow(`cgroup-unknown-member: ${unknown.pid} (${unknown.command})`);
    await expect(
      assertPm2PredecessorResourcesReleased(
        f.proof,
        {
          ...restart,
          scopeSnapshot: async () => ({
            identity: f.proof.scope,
            records: [record],
            listedPids: [record.pid, unknown.pid],
          }),
        },
        owner,
        successor,
      ),
    ).rejects.toThrow(`cgroup-unknown-member: ${unknown.pid} (gone)`);
    await expect(
      assertPm2PredecessorResourcesReleased(
        f.proof,
        { ...restart, probe: async () => ({ identity: 'reused-pid', liveness: 'gone' }) },
        owner,
        successor,
      ),
    ).rejects.toThrow('leader-epoch-unproven');
  },
);

linuxTest(
  'cgroup identity, namespaces and missing evidence refuse; diagnostics alone do not restart capture',
  async () => {
    const f = await resourceContractFixture();
    const membership = (await readFile('/proc/self/cgroup', 'utf8')).trim().slice(3);
    const info = await stat(`/sys/fs/cgroup${membership}`, { bigint: true });
    const scope = {
      path: membership,
      device: info.dev.toString(),
      inode: info.ino.toString(),
      cgroupNamespace: await readlink('/proc/self/ns/cgroup'),
      mountNamespace: await readlink('/proc/self/ns/mnt'),
    };
    await assertResourceScopeIdentity(scope);
    for (const change of [
      { inode: '0' },
      { mountNamespace: 'foreign' },
      { cgroupNamespace: 'foreign' },
      { path: '/synthetic-unissued' },
    ])
      await expect(assertResourceScopeIdentity({ ...scope, ...change })).rejects.toThrow(
        'cgroup-identity-unavailable',
      );
    await expect(
      assertPm2PredecessorResourcesReleased(f.proof, {
        ...f.readers,
        scopeSnapshot: async () => {
          throw Error('EACCES: census denied');
        },
      }),
    ).rejects.toThrow('EACCES: census denied');
    const native = await observeProcessInstance(process.pid);
    if (native.state !== 'observed' || native.instance.platform !== 'linux')
      throw Error('Native capture unavailable');
    const record = {
      ...ResourceProcessSchema.parse(f.records[0]),
      pid: process.pid,
      processGroupId: process.pid,
      sessionId: process.pid,
      startId: native.instance.startId,
    };
    const nativeStat = await readFile(`/proc/${process.pid}/stat`, 'utf8');
    const fields = nativeStat.slice(nativeStat.lastIndexOf(')') + 2).split(' ');
    fields[1] = '1';
    fields[2] = String(process.pid);
    fields[3] = String(process.pid);
    let tables = 0;
    const captureReaders: NonNullable<
      Parameters<typeof capturePm2PredecessorResources>[1]
    > = {
      processIds: async () => {
        tables++;
        return [String(process.pid)];
      },
      stat: async () => ({
        state: 'read',
        value: `${record.pid} (name-${tables}) ${fields.join(' ')}`,
      }),
      captureScope: async () => ({
        identity: f.proof.scope,
        records: [record],
        listedPids: [record.pid],
      }),
      scopeSnapshot: async () => ({
        identity: f.proof.scope,
        records: [record],
        listedPids: [record.pid],
      }),
      descriptors: async () => ({ state: 'read', value: [] }),
      tcpTables: f.readers.tcpTables,
    };
    expect(
      (await capturePm2PredecessorResources(process.pid, captureReaders)).leader.pid,
    ).toBe(process.pid);
    expect(tables).toBe(3);
    await expect(
      capturePm2PredecessorResources(process.pid, {
        ...captureReaders,
        captureScope: async () => {
          throw Error('cgroup namespace/capture unavailable');
        },
      }),
    ).rejects.toThrow('cgroup namespace/capture unavailable');
    const transient = {
      ...record,
      pid: process.pid + 50_000,
      parentPid: 1,
      command: 'mount',
      startId: '999999',
    };
    let transientCalls = 0;
    const recovered = await capturePm2PredecessorResources(process.pid, {
      ...captureReaders,
      scopeSnapshot: async () => {
        transientCalls += 1;
        return transientCalls === 1
          ? {
              identity: f.proof.scope,
              records: [record, transient],
              listedPids: [record.pid, transient.pid],
            }
          : {
              identity: f.proof.scope,
              records: [record],
              listedPids: [record.pid],
            };
      },
    });
    expect(transientCalls).toBe(2);
    expect(recovered.foreignMembers).toEqual([]);
    let persistentCalls = 0;
    await expect(
      capturePm2PredecessorResources(process.pid, {
        ...captureReaders,
        scopeSnapshot: async () => {
          persistentCalls += 1;
          return {
            identity: f.proof.scope,
            records: [record, transient],
            listedPids: [record.pid, transient.pid],
          };
        },
      }),
    ).rejects.toThrow(`cgroup-unknown-member: ${transient.pid} (mount)`);
    expect(persistentCalls).toBe(8);

    /*
     * Negative control: post-stop zero-point verification never allowlists command names
     * (`mount`, `df`) and never retries unknown descendants after predecessor stop.
     */
    for (const command of ['mount', 'df']) {
      let postStopReads = 0;
      const postStopUnknown = { ...transient, command };
      await expect(
        assertPm2PredecessorResourcesReleased(f.proof, {
          ...f.readers,
          scopeSnapshot: async () => {
            postStopReads += 1;
            return {
              identity: f.proof.scope,
              records: [postStopUnknown],
              listedPids: [postStopUnknown.pid],
            };
          },
        }),
      ).rejects.toThrow(`cgroup-unknown-member: ${postStopUnknown.pid} (${command})`);
      expect(postStopReads).toBe(1);
    }
  },
);
