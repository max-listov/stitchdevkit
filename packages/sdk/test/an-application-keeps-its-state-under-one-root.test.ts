import { expect, test } from 'bun:test';
import { applicationStateRoot, RELEASE_STATE_ROOT_ENV } from '../release/src/runtime.ts';

/*
 * Each project named its own state directory and fell back to the working directory, and the
 * fallback put a test spool into a release candidate. One name, set by whoever runs the
 * application, and a refusal where nobody did.
 */
test('the state root is the one the release or the gate set, else the development place, else a refusal', () => {
  expect(RELEASE_STATE_ROOT_ENV).toBe('DEVKIT_RELEASE_STATE_ROOT');
  expect(
    applicationStateRoot({
      development: '/ignored',
      environment: { DEVKIT_RELEASE_STATE_ROOT: '/srv/app/state' },
    }),
  ).toBe('/srv/app/state');
  expect(applicationStateRoot({ development: '.state', environment: {} })).toBe(
    `${process.cwd()}/.state`,
  );
  let missingMessage = '';
  try {
    applicationStateRoot({ environment: {} });
  } catch (error) {
    missingMessage = error instanceof Error ? error.message : String(error);
  }
  expect(missingMessage).toMatch(
    /^application-state-root-missing: DEVKIT_RELEASE_STATE_ROOT is not set\. .*development/,
  );
  expect(missingMessage).toContain('devkit verify --gate');
  expect(missingMessage).not.toContain('devkit-verify');
  expect(() =>
    applicationStateRoot({ environment: { DEVKIT_RELEASE_STATE_ROOT: 'logs' } }),
  ).toThrow('application-state-root-invalid');
});
