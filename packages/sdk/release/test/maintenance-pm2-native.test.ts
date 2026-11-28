import path from 'node:path';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';

import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import {
  MAINTENANCE_PM2_PARTS,
  runMaintenancePm2Part,
} from './fixtures/maintenance-pm2-native-part.ts';

const linuxTest = testRequiring(missingFrom(needs.linux(), needs.root()));

const roots = temporaryRoots();
linuxTest(
  `real maintenance connects Next, Bun, PM2 and SQLite through the engine CLI: ${MAINTENANCE_PM2_PARTS[0].join(', ')}`,
  async () =>
    runMaintenancePm2Part({
      part: 0,
      pm2Home: await roots.forSockets('maintenance-pm2-'),
      repositoryRoot: path.resolve(devkitPackageRoot, '../..'),
      scoped: nativeScopeCommand,
      run: runProcess,
    }),
  315000,
);
