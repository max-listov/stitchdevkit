import { readlink } from 'node:fs/promises';
import { observeProcessInstance } from 'stitchkit/process';
import { canonicalDigest } from '../../../src/index.ts';
import type { assertPm2PredecessorResourcesReleased } from '../../src/adapters/pm2-predecessor-resources.ts';
import {
  type Pm2PredecessorResources,
  Pm2PredecessorResourcesSchema,
} from '../../src/adapters/pm2-resource-contract.ts';

export type Readers = NonNullable<
  Parameters<typeof assertPm2PredecessorResourcesReleased>[1]
>;
export async function resourceContractFixture() {
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed' || observed.instance.platform !== 'linux')
    throw new Error('Linux native epoch unavailable');
  const pid = 2147483600; // Above Linux pid_max; no live group is signalled by these injected controls.
  const member = (one: number, startId: string): Pm2PredecessorResources['leader'] => ({
    pid: one,
    instance: { ...observed.instance, platform: 'linux', startId },
  });
  const root = member(pid, '100');
  const records = [
    {
      pid,
      parentPid: 1,
      processGroupId: pid,
      sessionId: pid,
      startId: '100',
      command: 'root',
      exited: false,
    },
    {
      pid: pid + 1,
      parentPid: pid,
      processGroupId: pid + 1,
      sessionId: pid + 1,
      startId: '101',
      command: 'browser',
      exited: false,
    },
    {
      pid: pid + 2,
      parentPid: pid + 1,
      processGroupId: pid + 1,
      sessionId: pid + 1,
      startId: '102',
      command: 'worker',
      exited: false,
    },
  ];
  const content = {
    schema: 'pm2-predecessor-resources/v2',
    leader: root,
    processGroupId: pid,
    networkNamespace: await readlink('/proc/self/ns/net'),
    members: [root, member(pid + 1, '101'), member(pid + 2, '102')],
    topology: records,
    groups: [
      { processGroupId: pid, sessionId: pid },
      { processGroupId: pid + 1, sessionId: pid + 1 },
    ],
    scope: {
      path: '/synthetic-unissued',
      device: '1',
      inode: '1',
      cgroupNamespace: 'synthetic',
      mountNamespace: 'synthetic',
    },
    foreignMembers: [member(pid + 10, '50')],
    listeners: [],
    capturedAt: new Date().toISOString(),
  };
  const seal = (one: Record<string, unknown>) =>
    Pm2PredecessorResourcesSchema.parse({
      ...one,
      digest: canonicalDigest(one),
    });
  const proof = seal(content);
  const readers: Readers = {
    probe: async () => ({ identity: 'pid-gone', liveness: 'gone' }),
    scopeIdentity: async () => {},
    processIds: async () => [],
    tcpTables: async () => [
      'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n',
    ],
    scopeSnapshot: async () => ({ identity: proof.scope, records: [], listedPids: [] }),
  };
  return { pid, member, content, proof, seal, readers, records };
}
