import { test } from 'bun:test';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { verifyIsolatedSdkConsumerInstall } from './fixtures/isolated-sdk-consumer-install-case.ts';

const tempRoot = temporaryRoots();

/** Actual SDK supply uses ordinary dependencies under hoisted linker and independent application versions. */
test('SDK packages own StitchKit under hoisted linker while the application has another version or none', async () => {
  await verifyIsolatedSdkConsumerInstall({
    root: await tempRoot('isolated-devkit-consumers-hoisted-'),
    socketRoot: await tempRoot.shortRoot('ws-'),
    linker: 'hoisted',
    checkArchive: true,
  });
}, 240_000);
