import { expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { probeProcessOwner } from 'stitchkit/process';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { canonicalDigest } from '../../src/index.ts';
import {
  assertPm2PredecessorResourcesReleased,
  assertPm2PredecessorResourcesStillReleased,
  capturePm2PredecessorResources,
} from '../src/adapters/pm2-predecessor-resources.ts';
import { captureResourceScope } from '../src/adapters/pm2-resource-scope.ts';
import { resourceOrphanFixture } from './fixtures/pm2-resource-orphan.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.command('python3')),
);
nativeTest(
  'a foreign birth during the first capture cannot enter the frozen foreign baseline',
  async () => {
    const f = await resourceOrphanFixture('foreign');
    try {
      await expect(
        capturePm2PredecessorResources(f.pid, {
          captureScope: async (pid) => {
            process.kill(f.subreaperPid, 'SIGUSR2');
            await f.orphan();
            return captureResourceScope(pid);
          },
        }),
      ).rejects.toThrow('cgroup-unknown-member');
      const child = await f.orphan();
      expect(await (await fetch(`http://127.0.0.1:${child.port}`)).text()).toBe('writer');
    } finally {
      await f.close();
    }
  },
  15000,
);
for (const mode of ['late', 'nested']) {
  nativeTest(
    `a late detached writer adopted by a captured foreign subreaper refuses (${mode})`,
    async () => {
      const selected = mode === 'nested' ? 'nested' : 'late';
      const f = await resourceOrphanFixture(selected);
      let scopePath: string | undefined;
      try {
        const proof = await capturePm2PredecessorResources(f.pid);
        scopePath = proof.scope.path;
        expect(proof.foreignMembers.some((member) => member.pid === f.subreaperPid)).toBe(
          true,
        );
        process.kill(f.pid, 'SIGUSR1');
        const child = await f.orphan();
        await until(
          async () =>
            (await probeProcessOwner(f.pid, proof.leader.instance)).identity ===
            'pid-gone',
          5000,
          'old parent gone before verdict',
        );
        const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        expect(Number(fields[1])).toBe(f.subreaperPid);
        expect(Number(fields[2])).toBe(child.pid);
        expect(Number(fields[3])).toBe(child.pid);
        await expect(assertPm2PredecessorResourcesReleased(proof)).rejects.toThrow(
          'cgroup-unknown-member',
        );
        expect(await (await fetch(`http://127.0.0.1:${child.port}`)).text()).toBe(
          'writer',
        );
        expect(await Bun.file(`/proc/${child.pid}/stat`).exists()).toBe(true);
      } finally {
        await f.close(scopePath);
      }
    },
    15000,
  );
}

nativeTest(
  'the exact foreign baseline survives closure; a later foreign birth requires an owner checkpoint',
  async () => {
    const f = await resourceOrphanFixture('foreign');
    try {
      const proof = await capturePm2PredecessorResources(f.pid);
      process.kill(f.pid, 'SIGUSR1');
      await until(
        async () =>
          (await probeProcessOwner(f.pid, proof.leader.instance)).identity === 'pid-gone',
        5000,
        'predecessor exited cleanly',
      );
      const owner = canonicalDigest({ attempt: 'first', row: f.pid });
      const closed = await assertPm2PredecessorResourcesReleased(proof, {}, owner);
      expect(closed.scopeUnknownRemaining).toBe(0);
      expect(proof.foreignMembers.some((member) => member.pid === f.subreaperPid)).toBe(
        true,
      );
      process.kill(f.subreaperPid, 'SIGUSR2');
      const child = await f.orphan();
      await expect(
        assertPm2PredecessorResourcesReleased(proof, {}, owner),
      ).rejects.toThrow('cgroup-unknown-member');
      await expect(
        assertPm2PredecessorResourcesStillReleased(proof, closed, owner),
      ).resolves.toBeUndefined();
      await expect(
        assertPm2PredecessorResourcesStillReleased(
          proof,
          closed,
          canonicalDigest({ attempt: 'other' }),
        ),
      ).rejects.toThrow('closure-owner-mismatch');
      await expect(
        assertPm2PredecessorResourcesStillReleased(
          proof,
          { ...closed, digest: 'f'.repeat(64) },
          owner,
        ),
      ).rejects.toThrow('closure checksum');
      const { digest: _digest, ...content } = proof;
      const replaced = { ...content, scope: { ...proof.scope, inode: '0' } };
      await expect(
        assertPm2PredecessorResourcesReleased({
          ...replaced,
          digest: canonicalDigest(replaced),
        }),
      ).rejects.toThrow('cgroup-identity-unavailable');
      expect(await (await fetch(`http://127.0.0.1:${child.port}`)).text()).toBe('writer');
    } finally {
      await f.close();
    }
  },
  15000,
);
