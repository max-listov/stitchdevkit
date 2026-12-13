import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { releaseRedactionValues } from '../src/engine/run/stage-runner.ts';
import { attemptLogFileName } from '../src/release/log-artifact-contract.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { staticSiteFixture } from './fixtures/static-site.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A site reads no environment, so its first release writes the environment file itself, empty, in
 * `prepare`. The stage log is opened before the first stage and read that file for the values it
 * must hide: absent, the redaction source counted as unavailable and the whole first release ran
 * without a log, so the operator received not one event of the node's progress.
 */
test('the first release of a site, before its environment file exists, keeps its stage log', async () => {
  const site = await staticSiteFixture();
  /* Log artifacts are kept for a run that has an invocation to correlate them with. */
  const options = ReleaseOptionsSchema.parse({
    ...site.options,
    invocationId: randomUUID(),
  });
  const layout = createReleaseLayout(options);
  expect(layout.environmentRead).toBe(false);
  await rm(layout.environmentFile, { force: true });

  await runRelease(options);

  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
  );
  expect(attempt.status).toBe('verified');
  expect(attempt.logArtifacts.length).toBeGreaterThan(0);
  expect(
    attempt.logArtifacts.filter((artifact) => artifact.status !== 'available'),
  ).toEqual([]);
  const log = await readFile(
    path.join(layout.attemptsRoot, attemptLogFileName(options.sha, attempt.attemptId)),
    'utf8',
  );
  expect(log).toContain('"type":"stage-start"');
  /* The release wrote the file it found absent, empty and private. */
  expect((await stat(layout.environmentFile)).mode & 0o777).toBe(0o600);
  expect(await readFile(layout.environmentFile, 'utf8')).toBe('');
});

test('a project that reads its environment has no redaction source without the file', async () => {
  const fixture = await createReleaseFixture();
  const options = ReleaseOptionsSchema.parse(fixture.options);
  const layout = createReleaseLayout(options);
  expect(layout.environmentRead).toBe(true);
  await rm(layout.environmentFile, { force: true });
  await expect(releaseRedactionValues(options, layout)).rejects.toThrow('ENOENT');
});

test('the values the node issued a deployment are hidden from its stage log beside the file', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    'FIXTURE=true\nAPP_SECRET=fixture-secret-value\n',
    { mode: 0o600 },
  );
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    nodeIssuedDatabase: {
      DATABASE_URL: 'postgres://example-user:example-password@127.0.0.1/app',
    },
  });
  const values = await releaseRedactionValues(options, createReleaseLayout(options));
  expect(values).toContain('fixture-secret-value');
  expect(values).not.toContain('true');
  expect(values).toContain('postgres://example-user:example-password@127.0.0.1/app');
  expect(values).toContain('example-password');
});
