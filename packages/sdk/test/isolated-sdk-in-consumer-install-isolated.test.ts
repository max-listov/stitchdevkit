import { test } from 'bun:test';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { verifyIsolatedSdkConsumerInstall } from './fixtures/isolated-sdk-consumer-install-case.ts';

const tempRoot = temporaryRoots();

/** Actual SDK supply uses ordinary dependencies under isolated linker and independent application versions. */
test('SDK packages own StitchKit under isolated linker while the application has another version or none', async () => {
  await verifyIsolatedSdkConsumerInstall({
    root: await tempRoot('isolated-devkit-consumers-isolated-'),
    socketRoot: await tempRoot.shortRoot('ws-'),
    linker: 'isolated',
    checkArchive: false,
  });
}, 240_000);
