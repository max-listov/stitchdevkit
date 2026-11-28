import { expect, test } from 'bun:test';
import { captureHostAppFailureEventFromEnvironment } from '../src/host-apps/failure-environment.ts';

const validInvocation = {
  args: ['start', 'catalog-app/primary/production/web'],
  env: { INVOCATION_ID: '1'.repeat(32), DEVKIT_RELEASE_SHA: 'a'.repeat(40) },
};

/** The refusal runs first: root with the same call goes on to judge the invocation itself. */
test('host app event capture refuses a caller that is not root', async () => {
  for (const uid of [1, 1000, 65534]) {
    await expect(
      captureHostAppFailureEventFromEnvironment({ ...validInvocation, uid }),
    ).rejects.toThrow('Host app event capture requires root');
  }
  await expect(
    captureHostAppFailureEventFromEnvironment({ ...validInvocation, args: [], uid: 0 }),
  ).rejects.toThrow('Invalid host app event capture invocation');
});
