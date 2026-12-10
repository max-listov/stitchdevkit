import { expect } from 'bun:test';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';

testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('stitchwire')),
)(
  'application services cross a native isolated Wire broker under managed systemd',
  async () => {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        path.join(import.meta.dir, 'fixtures/application-wire-native.fixture.ts'),
      ],
      process.cwd(),
      { timeoutMs: 180_000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stdout).toContain(
      '"applicationWireNative":"systemd","status":"verified"',
    );
    console.log(result.stdout);
  },
  190_000,
);
