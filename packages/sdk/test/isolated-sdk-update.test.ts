import { test } from 'bun:test';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { verifyMixedRootIsolatedUpdate } from './fixtures/isolated-sdk-update-case.ts';

const tempRoot = temporaryRoots();

test('real hoisted mixed-root installation and repeated update preserve both ordinary dependency graphs', async () => {
  await verifyMixedRootIsolatedUpdate(
    await tempRoot('devkit-qualified-update-hoisted-'),
    await tempRoot('devkit-qualified-suite-hoisted-'),
    'hoisted',
  );
}, 240_000);
