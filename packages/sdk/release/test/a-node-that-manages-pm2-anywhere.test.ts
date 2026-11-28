import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';

const tempRoot = temporaryRoots();

async function owner(input: {
  platform: NodeJS.Platform;
  pm2Command?: string | undefined;
}) {
  const stateRoot = await tempRoot('devkit-pm2-anywhere-');
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'node-alpha',
    environment: 'production',
    stateRoot,
    ...(input.pm2Command === undefined ? {} : { pm2Command: input.pm2Command }),
  });
  return await createInstalledRuntimeOwner({
    profile,
    platform: input.platform,
    /* This host is not the platform under test; the boot identity is not either. */
    bootId: async () => 'b'.repeat(64),
  });
}

describe('a node that supervises with PM2, whichever platform it is', () => {
  /*
   * The adapter asks PM2 as a command and reads `pm2 jlist`, so nothing about it
   * is Linux-specific — but it was registered inside the Linux branch, so the
   * same service under PM2 was a first-class target on one node and unmanageable
   * on another, and a consumer had to know the platform to draw a button.
   */
  const platforms: NodeJS.Platform[] = ['linux', 'darwin'];
  for (const platform of platforms) {
    test(`declares pm2 with the same operations on ${platform}`, async () => {
      const node = await owner({ platform, pm2Command: '/opt/bin/pm2' });
      const capabilities = await node.capabilities();
      const pm2 = capabilities.drivers.find((entry) => entry.target === 'pm2');
      expect(pm2?.operations).toEqual(['observe', 'start', 'stop']);
      expect(pm2?.readiness).toEqual(['adapter']);
      /*
       * What the kind can present. PM2 usually writes two files and rotates them
       * apart, and there is no invented combined channel merging them by a clock
       * they do not share — but PM2 also accepts one path for both streams, and
       * such a target has one combined channel instead of two. Which of the two
       * shapes a given target has is answered by reading that target, so this
       * list is the possible set and the read is the fact.
       */
      expect(pm2?.streams).toEqual(['out', 'err', 'combined']);
      /* Restart is derived from start and stop, so it fences in pm2 as well. */
      const restart = capabilities.operations.find((entry) => entry.id === 'restart');
      expect(restart?.status).toBe('supported');
      expect(restart?.targets).toContain('pm2');
    });
  }

  test('declares no pm2 when the node does not say where PM2 is', async () => {
    const node = await owner({ platform: 'darwin' });
    const capabilities = await node.capabilities();
    expect(capabilities.drivers.find((entry) => entry.target === 'pm2')).toBeUndefined();
    expect(
      capabilities.operations.find((entry) => entry.id === 'restart')?.targets,
    ).not.toContain('pm2');
  });
});
