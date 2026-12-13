import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createSuiteFixture } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

test('the version of the application StitchKit never blocks an install plan', async () => {
  for (const version of ['0.106.1', '0.109.0', undefined]) {
    const fixture = await createSuiteFixture(tempRoot);
    const packageFile = path.join(fixture.consumerRoot, 'package.json');
    const initial = JSON.stringify({
      name: 'app',
      private: true,
      dependencies: { stitchkit: version ?? '0.108.0' },
    });
    await writeFile(packageFile, initial);
    await mkdir(path.join(fixture.consumerRoot, 'node_modules/stitchkit'), {
      recursive: true,
    });
    await writeFile(
      path.join(fixture.consumerRoot, 'node_modules/stitchkit/package.json'),
      JSON.stringify({ name: 'stitchkit', version }),
    );
    const plan = await createConsumerInstallPlan(fixture);
    expect(plan.nextIdentity.version).toBe(MINIMUM_CONSUMER_RELEASE);
    expect(
      JSON.parse(plan.packageContents[packageFile] ?? '{}').dependencies.stitchkit,
    ).toBe(version ?? '0.108.0');
    expect(await readFile(packageFile, 'utf8')).toBe(initial);
  }
});
