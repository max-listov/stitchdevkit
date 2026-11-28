import assert from 'node:assert/strict';
import path from 'node:path';
import { readLauncherPhase } from '../../src/artifact/launcher-evidence-storage.ts';
import { readDeploymentDatabases } from '../../src/deployment/database-registry.ts';
import { readInstalledAppsVersion } from '../../src/node/commands/export-inventory.ts';
import {
  readNodeSurfaceHold,
  releaseNodeSurfaceHold,
} from '../../src/node/update/hold.ts';
import { updateNodeSurface } from '../../src/node/update/surface-update.ts';

const root = process.argv[2];
if (!root || !process.setuid || !process.setgid)
  throw new Error('permission-control-unavailable');
process.setgid(65534);
process.setuid(65534);
await assert.rejects(() => readLauncherPhase(root), { code: 'FILE_IO_ERROR' });
await assert.rejects(() => readDeploymentDatabases(root), { code: 'FILE_IO_ERROR' });
await assert.rejects(() => readNodeSurfaceHold(root), { code: 'hold-unavailable' });
await assert.rejects(() => releaseNodeSurfaceHold(root), { code: 'hold-unavailable' });
const libraryRoot = path.join(root, 'private-surface');
await assert.rejects(() => readInstalledAppsVersion(libraryRoot), { code: 'EACCES' });
let applied = 0;
const result = await updateNodeSurface({
  platform: 'linux',
  stateRoot: root,
  targetRoot: root,
  libraryRoot,
  apply: async () => {
    applied++;
    return { ok: true, detail: 'must not run' };
  },
});
assert.equal(result.status, 'unavailable');
assert.equal(result.resolvesFrom, 'nothing');
assert.equal(result.availableVersion, null);
assert.equal(result.installedVersion, null);
// The refusal names the errno that caused it, so an operator can tell a permission
// problem from a missing install without reproducing the read.
assert.ok(
  result.detail.startsWith('surface update refused: installed-version-unavailable: '),
  result.detail,
);
assert.match(result.detail, /EACCES: permission denied/);
assert.equal(applied, 0);
console.log(JSON.stringify({ permissionRefused: true, applyCalls: applied }));
