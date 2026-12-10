import { needs, testRequiring } from '../../../../../test/fixtures/native-required.ts';

/**
 * What the Linux updater and installer entry points lack on this run: they require the real
 * host root identity, which a macOS host does not. `null` when nothing is missing.
 */
export const nodeUpdateMissing = process.platform === 'darwin' ? null : needs.root();

/**
 * A test that drives those entry points. On a run without root it is skipped, and under
 * `DEVKIT_REQUIRE_NATIVE=1` it fails naming what is missing, like every privileged test.
 */
export const nodeUpdateTest = testRequiring(nodeUpdateMissing);
