import { expect, test } from 'bun:test';
import { describeHistoricalPm2 } from './fixtures/historical-pm2-boot.ts';

/*
 * PM2 starts a relative `script` from the app's `cwd`, so a historical ecosystem that wrote
 * `cwd: './packages/api', script: 'dist/index.js'` ran `packages/api/dist/index.js`.
 */
test('a relative script is read from the app cwd and an absolute one as it is', () => {
  const root = '/srv/example/releases/abc';
  const boot = describeHistoricalPm2(
    {
      apps: [
        { name: 'api', cwd: './packages/api', script: 'dist/index.js' },
        {
          name: 'web',
          cwd: `${root}/packages/web`,
          script: `${root}/packages/web/server.js`,
        },
      ],
    },
    root,
  );
  expect(boot.api).toMatchObject({
    cwd: 'packages/api',
    executable: 'packages/api/dist/index.js',
  });
  expect(boot.web).toMatchObject({
    cwd: 'packages/web',
    executable: 'packages/web/server.js',
  });
});

test('a script that climbs from its cwd stays a release path, and one that leaves the release is refused', () => {
  const root = '/srv/example/releases/abc';
  expect(
    describeHistoricalPm2(
      { apps: [{ name: 'api', cwd: './packages/api', script: '../shared/run.js' }] },
      root,
    ).api,
  ).toMatchObject({ executable: 'packages/shared/run.js' });
  expect(() =>
    describeHistoricalPm2(
      { apps: [{ name: 'api', cwd: './packages/api', script: '../../../outside.js' }] },
      root,
    ),
  ).toThrow('path must stay inside');
});
