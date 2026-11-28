import { expect } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import type { ProcessRead } from '../../src/process-descriptors.ts';
import {
  assertPm2PredecessorResourcesReleased,
  capturePm2PredecessorResources,
} from '../src/adapters/pm2-predecessor-resources.ts';

import { Pm2PredecessorResourcesSchema } from '../src/adapters/pm2-resource-contract.ts';

const temporaryRoot = temporaryRoots();
/* Process-group and listener capture reads Linux's process table; elsewhere it refuses by name. */
const linuxTest = testRequiring(missingFrom(needs.linux(), needs.root()));
const ReadySchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
  extraPort: z.number().int().positive(),
});
const ChildSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
});

async function predecessor(
  mode: 'leader' | 'child' | 'late-child' | 'escaped' | 'zombie' = 'leader',
  isolated = true,
) {
  const root = await temporaryRoot('pm2-predecessor-resources-');
  const readyFile = path.join(root, 'ready.json');
  const childFile = path.join(root, 'child.json');
  const entrypoint = path.join(root, 'predecessor.js');
  const childSource = `
const fs = require('node:fs');
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('child')});
fs.writeFileSync(${JSON.stringify(`${childFile}.partial`)}, JSON.stringify({pid:process.pid,port:server.port}));
fs.renameSync(${JSON.stringify(`${childFile}.partial`)}, ${JSON.stringify(childFile)});
`;
  await writeFile(
    entrypoint,
    `
const fs = require('node:fs');
let child;
const startChild = () => {
  child = Bun.spawn([process.execPath,'-e',${JSON.stringify(childSource)}], {detached:${mode === 'escaped'},stdin:'ignore',stdout:'ignore',stderr:'inherit'});
};
${mode === 'child' || mode === 'escaped' ? 'startChild();' : ''}
${mode === 'zombie' ? "child = Bun.spawn(['sh','-c','true & exec sleep 60'],{stdin:'ignore',stdout:'ignore',stderr:'inherit'});" : ''}
process.on('SIGUSR1', startChild);
process.on('SIGINT', () => process.exit(1));
process.on('SIGTERM', async () => {
  if (child && child.exitCode === null) child.kill('SIGTERM');
  if (child) await child.exited;
  process.exit(0);
});
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('old')});
const extra = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('undeclared')});
/* Written whole, then named: a reader that sees the file sees all of it. */
fs.writeFileSync(${JSON.stringify(`${readyFile}.partial`)}, JSON.stringify({pid:process.pid,port:server.port,extraPort:extra.port}));
fs.renameSync(${JSON.stringify(`${readyFile}.partial`)}, ${JSON.stringify(readyFile)});
`,
  );
  const child = spawnUnderTest(
    await nativeScopeCommand([process.execPath, entrypoint], root),
    {
      cwd: root,
      detached: isolated,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    },
  );
  try {
    await until(() => Bun.file(readyFile).exists(), 5000, 'predecessor listeners opened');
    const ready = ReadySchema.parse(JSON.parse(await readFile(readyFile, 'utf8')));
    expect(ready.pid).toBe(child.pid);
    if (mode === 'child' || mode === 'escaped')
      await until(
        () => Bun.file(childFile).exists(),
        5000,
        'predecessor child opened its listener',
      );
    return { child, ready, childFile };
  } catch (cause) {
    await stopProcessGroup(child);
    throw cause;
  }
}

linuxTest(
  'actual exit1 releases the exact Linux group and both owned TCP listeners',
  async () => {
    const f = await predecessor();
    try {
      const proof = await capturePm2PredecessorResources(f.child.pid);
      expect(Pm2PredecessorResourcesSchema.parse(proof)).toEqual(proof);
      expect(proof.leader.pid).toBe(f.child.pid);
      expect(proof.leader.instance.platform).toBe('linux');
      expect(proof.processGroupId).toBe(f.child.pid);
      expect(proof.members.map((member) => member.pid)).toEqual([f.child.pid]);
      expect(proof.listeners.map((listener) => listener.port)).toEqual(
        [f.ready.port, f.ready.extraPort].sort((a, b) => a - b),
      );
      await expect(assertPm2PredecessorResourcesReleased(proof)).rejects.toThrow(
        'leader-still-present',
      );
      expect(await (await fetch(`http://127.0.0.1:${f.ready.port}`)).text()).toBe('old');
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      expect(await assertPm2PredecessorResourcesReleased(proof)).toMatchObject({
        schema: 'pm2-predecessor-resources-released/v2',
        proofDigest: proof.digest,
        leaderGone: true,
        groupGone: true,
        membersRemaining: 0,
        listenersRemaining: 0,
      });
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'a surviving captured descendant refuses after the real leader exit',
  async () => {
    const f = await predecessor('child');
    try {
      const descendant = ChildSchema.parse(
        JSON.parse(await readFile(f.childFile, 'utf8')),
      );
      const proof = await capturePm2PredecessorResources(f.child.pid);
      expect(proof.members.map((member) => member.pid)).toContain(descendant.pid);
      expect(proof.listeners.map((listener) => listener.port)).toContain(descendant.port);
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      await expect(assertPm2PredecessorResourcesReleased(proof)).rejects.toThrow(
        'member-still-present',
      );
      expect(await (await fetch(`http://127.0.0.1:${descendant.port}`)).text()).toBe(
        'child',
      );
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'a group member born after capture refuses even when it was not in the captured list',
  async () => {
    const f = await predecessor('late-child');
    try {
      const proof = await capturePm2PredecessorResources(f.child.pid);
      expect(proof.members).toHaveLength(1);
      f.child.kill('SIGUSR1');
      await until(
        () => Bun.file(f.childFile).exists(),
        5000,
        'late child listener opened',
      );
      const descendant = ChildSchema.parse(
        JSON.parse(await readFile(f.childFile, 'utf8')),
      );
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      await expect(assertPm2PredecessorResourcesReleased(proof)).rejects.toThrow(
        'group-still-present',
      );
      expect(await (await fetch(`http://127.0.0.1:${descendant.port}`)).text()).toBe(
        'child',
      );
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'capture refuses a shared group and admits an exclusively owned detached child group',
  async () => {
    const shared = await predecessor('leader', false);
    try {
      await expect(capturePm2PredecessorResources(shared.child.pid)).rejects.toThrow(
        'group-not-isolated',
      );
    } finally {
      await stopProcessGroup(shared.child);
    }
    const escaped = await predecessor('escaped');
    try {
      const proof = await capturePm2PredecessorResources(escaped.child.pid);
      expect(proof.groups.length).toBe(2);
      escaped.child.kill('SIGTERM');
      expect(await escaped.child.exited).toBe(0);
      expect(
        (await assertPm2PredecessorResourcesReleased(proof)).scopeUnknownRemaining,
      ).toBe(0);
    } finally {
      await stopProcessGroup(escaped.child);
    }
  },
  15000,
);

linuxTest(
  'a foreign listener reusing a captured port does not own the predecessors resources',
  async () => {
    const f = await predecessor();
    try {
      const proof = await capturePm2PredecessorResources(f.child.pid);
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      const foreign = Bun.serve({
        hostname: '127.0.0.1',
        port: f.ready.extraPort,
        fetch: () => new Response('foreign'),
      });
      try {
        expect((await assertPm2PredecessorResourcesReleased(proof)).groupGone).toBe(true);
        expect(await (await fetch(`http://127.0.0.1:${f.ready.extraPort}`)).text()).toBe(
          'foreign',
        );
      } finally {
        await foreign.stop(true);
      }
      expect((await assertPm2PredecessorResourcesReleased(proof)).groupGone).toBe(true);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'unknown process, native epoch, descriptor and listener evidence never permits capture or release',
  async () => {
    const f = await predecessor();
    try {
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          processIds: async () => {
            throw new Error('proc listing denied');
          },
        }),
      ).rejects.toThrow('process-table-unavailable');
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          stat: async () => ({ state: 'refused', code: 'EACCES' }),
        }),
      ).rejects.toThrow('process-table-unavailable');
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          observe: async () => ({
            state: 'unavailable',
            cause: new Error('native reader denied'),
          }),
        }),
      ).rejects.toThrow('epoch-unavailable');
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          descriptors: async () => ({ state: 'refused', code: 'EPERM' }),
        }),
      ).rejects.toThrow('descriptors-unavailable');
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          tcpTables: async () => [],
        }),
      ).rejects.toThrow('listener-table-unavailable');
      const proof = await capturePm2PredecessorResources(f.child.pid);
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      await expect(
        assertPm2PredecessorResourcesReleased(proof, {
          probe: async () => ({
            liveness: 'not-probed',
            identity: 'unavailable',
            cause: new Error('probe denied'),
          }),
        }),
      ).rejects.toThrow('leader-epoch-unproven');
      await expect(
        assertPm2PredecessorResourcesReleased(proof, {
          processIds: async () => {
            throw new Error('proc listing denied');
          },
        }),
      ).rejects.toThrow('process-table-unavailable');
      await expect(
        assertPm2PredecessorResourcesReleased(proof, {
          tcpTables: async () => {
            throw new Error('tcp table denied');
          },
        }),
      ).rejects.toThrow('listener-table-unavailable');
      expect((await assertPm2PredecessorResourcesReleased(proof)).leaderGone).toBe(true);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'a reused leader PID, altered checksum or inconsistent group proof refuses',
  async () => {
    const f = await predecessor();
    try {
      const proof = await capturePm2PredecessorResources(f.child.pid);
      f.child.kill('SIGINT');
      expect(await f.child.exited).toBe(1);
      await expect(
        assertPm2PredecessorResourcesReleased(proof, {
          probe: async (pid, instance) =>
            pid === proof.leader.pid
              ? { liveness: 'gone', identity: 'reused-pid' }
              : probeProcessOwner(pid, instance),
        }),
      ).rejects.toThrow('leader-epoch-unproven');
      await expect(
        assertPm2PredecessorResourcesReleased({ ...proof, digest: 'f'.repeat(64) }),
      ).rejects.toThrow('checksum');
      const { digest: _digest, ...content } = proof;
      const changed = { ...content, processGroupId: proof.processGroupId + 1 };
      expect(
        Pm2PredecessorResourcesSchema.safeParse({
          ...changed,
          digest: canonicalDigest(changed),
        }).success,
      ).toBe(false);
      expect((await assertPm2PredecessorResourcesReleased(proof)).leaderGone).toBe(true);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'an exiting foreign proc row is re-read; disappearance is proven and persistent unknown identity refuses',
  async () => {
    const f = await predecessor();
    const foreignPid = 2147483646;
    const foreignStat = `${foreignPid} (exiting) X 0 -1 -1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0`;
    try {
      for (const next of ['gone', 'read', 'refused']) {
        let reads = 0;
        const capture = () =>
          capturePm2PredecessorResources(f.child.pid, {
            processIds: async () => [String(f.child.pid), String(foreignPid)],
            stat: async (pid) => {
              if (pid !== foreignPid)
                return {
                  state: 'read',
                  value: await readFile(`/proc/${pid}/stat`, 'utf8'),
                };
              reads++;
              if (reads === 1 || next === 'read')
                return { state: 'read', value: foreignStat };
              if (next === 'refused') return { state: 'refused', code: 'EACCES' };
              return { state: 'gone' };
            },
          });
        if (next === 'gone') {
          const proof = await capture();
          expect(proof.members.map((member) => member.pid)).toEqual([f.child.pid]);
          expect(reads).toBeGreaterThanOrEqual(2);
        } else await expect(capture()).rejects.toThrow('process-table-unavailable');
      }
      let reads = 0;
      const realStat = await readFile(`/proc/${f.child.pid}/stat`, 'utf8');
      const fields = realStat.slice(realStat.lastIndexOf(')') + 2).split(' ');
      fields[2] = '-1';
      const exiting = `${realStat.slice(0, realStat.lastIndexOf(')') + 2)}${fields.join(' ')}`;
      const proof = await capturePm2PredecessorResources(f.child.pid, {
        processIds: async () => [String(f.child.pid)],
        stat: async () => ({ state: 'read', value: ++reads === 1 ? exiting : realStat }),
      });
      expect(proof.leader.pid).toBe(f.child.pid);
      expect(reads).toBeGreaterThanOrEqual(2);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'an exited member its parent has not reaped is not part of the captured group',
  async () => {
    const f = await predecessor('zombie');
    try {
      const zombie = await untilRead(
        async () => {
          for (const entry of await readdir('/proc')) {
            if (!/^\d+$/.test(entry)) continue;
            const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(
              // tolerates: a process listed a moment ago may already have gone.
              () => '',
            );
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (fields[0] === 'Z' && fields[2] === String(f.child.pid))
              return Number(entry);
          }
          return undefined;
        },
        (pid) => pid !== undefined,
        5000,
        'the group holds an unreaped child',
      );
      const proof = await capturePm2PredecessorResources(f.child.pid);
      const pids = proof.members.map((member) => member.pid);
      expect(pids).toContain(f.child.pid);
      expect(pids).not.toContain(zombie);
      expect(pids.length).toBe(2);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);

linuxTest(
  'a non-leader that leaves during capture is captured again; one that keeps changing refuses by name',
  async () => {
    const f = await predecessor();
    /* Each other PID is a group member for its first read and has exited by the next one. */
    const read = new Set<number>();
    const exitingMembers = async (pid: number): Promise<ProcessRead<string>> => {
      if (pid === f.child.pid)
        return { state: 'read', value: await readFile(`/proc/${pid}/stat`, 'utf8') };
      if (read.has(pid)) return { state: 'gone' };
      read.add(pid);
      const group = f.child.pid;
      return {
        state: 'read',
        value: `${pid} (python3) S ${group} ${group} ${group} 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 ${pid} 0`,
      };
    };
    try {
      let tables = 0;
      const once = await capturePm2PredecessorResources(f.child.pid, {
        processIds: async () =>
          ++tables === 1 ? [String(f.child.pid), '2147483600'] : [String(f.child.pid)],
        stat: exitingMembers,
      });
      expect(once.members.map((member) => member.pid)).toEqual([f.child.pid]);
      expect(tables).toBeGreaterThan(2);

      let next = 2147483500;
      await expect(
        capturePm2PredecessorResources(f.child.pid, {
          processIds: async () => [String(f.child.pid), String(++next)],
          stat: exitingMembers,
        }),
      ).rejects.toThrow('group-unstable: 2147483502 (python3), 2147483503 (python3)');
      expect(next).toBe(2147483509);
    } finally {
      await stopProcessGroup(f.child);
    }
  },
  15000,
);
