import { describe, expect, test } from 'bun:test';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('release project contract', () => {
  test('parses one declarative project with optional build cache', async () => {
    const fixture = await createReleaseFixture();
    expect(fixture.project.id).toBe('fixture');
    expect(fixture.project.processes).toHaveLength(1);
    expect(fixture.project.buildCaches).toHaveLength(1);
  });

  test('requires compare-and-swap identity for rollback', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'rollback',
      }),
    ).toThrow('rollback requires --expected-current');
  });

  test('only a rollback leaves its public verification to its caller', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      ReleaseOptionsSchema.parse({ ...fixture.options, publicVerification: 'deferred' }),
    ).toThrow('only a rollback leaves its public verification to its caller');
    expect(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'rollback',
        expectedCurrent: fixture.options.sha,
        publicVerification: 'deferred',
      }).publicVerification,
    ).toBe('deferred');
    expect(ReleaseOptionsSchema.parse(fixture.options).publicVerification).toBe('run');
  });

  test('rejects an environment-backed probe without a complete availability contract', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      boundReleaseProject({
        ...fixture.project,
        probes: [
          {
            id: 'invalid-environment-probe',
            phase: 'post-activation',
            availability: {
              environmentNames: [],
              requirement: 'required',
              remediation: 'Configure the release environment',
            },
            async verify() {},
          },
        ],
      }),
    ).toThrow('release probe is invalid');
  });
});
