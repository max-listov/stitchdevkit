import { test } from 'bun:test';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { verifyMixedRootIsolatedUpdate } from './fixtures/isolated-sdk-update-case.ts';

const tempRoot = temporaryRoots();

test('real isolated mixed-root installation and repeated update preserve both ordinary dependency graphs', async () => {
  await verifyMixedRootIsolatedUpdate(
    await tempRoot('devkit-qualified-update-isolated-'),
    await tempRoot('devkit-qualified-suite-isolated-'),
    'isolated',
  );
}, 240_000);
