import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { planConsumerUpdate } from '../src/consumer-update/update.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

test('doctor passes over a large ignored directory and still finds an active previous-release pin', async () => {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  const root = current.consumerRoot;
  await requireProcess(['git', 'add', '-A'], root);
  await requireProcess(
    [
      'git',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=T',
      'commit',
      '-qm',
      'state',
    ],
    root,
  );
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    current.origin,
  );
  const update = await planConsumerUpdate({
    consumerRoot: root,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  await applyPlanUnderTest(update.plan, update.staleReferences, update.digestScan);
  const oldDigest: string = JSON.parse(
    await readFile(current.suiteManifestPath, 'utf8'),
  ).suiteDigest;
  const newDigest: string = JSON.parse(
    await readFile(next.suiteManifestPath, 'utf8'),
  ).suiteDigest;
  const active = path.join(root, 'active-config.json');
  await writeFile(active, JSON.stringify({ pin: oldDigest }));
  await writeFile(path.join(root, '.gitignore'), 'ignored/\n');
  const ignored = path.join(root, 'ignored');
  await mkdir(ignored);
  for (let offset = 0; offset < 5000; offset += 50) {
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        writeFile(
          path.join(ignored, `${'build-output-'.repeat(10)}${offset + i}.txt`),
          oldDigest,
        ),
      ),
    );
  }
  const first = await doctorConsumer({ root, publicKeyPem: next.binding.publicKeyPem });
  const failed = first.checks.find((check) => check.id === 'previous-release-pins');
  expect(failed).toMatchObject({ status: 'failed', blocking: true });
  expect(failed?.detail).toContain('active-config.json:1');
  expect(failed?.detail).not.toContain('ignored/');
  await writeFile(active, JSON.stringify({ pin: newDigest }));
  const second = await doctorConsumer({ root, publicKeyPem: next.binding.publicKeyPem });
  expect(
    second.checks.find((check) => check.id === 'previous-release-pins'),
  ).toMatchObject({ status: 'passed' });
}, 45_000);
