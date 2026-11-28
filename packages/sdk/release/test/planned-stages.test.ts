import { describe, expect, test } from 'bun:test';
import { resolveReleasePlannedStages } from '../src/engine/planned-stages.ts';

describe('immutable release stage plan', () => {
  test('resolves every fixed command route in execution order', () => {
    const fixed = {
      hasActiveRelease: true,
      mutationBeforeBuild: false,
      contentSelected: false,
    };
    expect(resolveReleasePlannedStages({ ...fixed, command: 'verify' })).toEqual([
      'verify',
    ]);
    expect(resolveReleasePlannedStages({ ...fixed, command: 'prewarm' })).toEqual([
      'sync',
      'prepare',
    ]);
    expect(resolveReleasePlannedStages({ ...fixed, command: 'rehearse' })).toEqual([
      'sync',
      'prepare',
      'preflight',
      'candidate',
      'cleanup',
    ]);
    expect(resolveReleasePlannedStages({ ...fixed, command: 'deploy' })).toEqual([
      'candidate',
      'migrate',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(resolveReleasePlannedStages({ ...fixed, command: 'rollback' })).toEqual([
      'activate',
      'verify',
      'cleanup',
    ]);
  });

  test('places conditional mutation stages without deriving a second count', () => {
    expect(
      resolveReleasePlannedStages({
        command: 'auto',
        hasActiveRelease: false,
        mutationBeforeBuild: true,
        contentSelected: true,
      }),
    ).toEqual([
      'sync',
      'prepare',
      'migrate',
      'seed',
      'content',
      'build',
      'preflight',
      'candidate',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(
      resolveReleasePlannedStages({
        command: 'bootstrap',
        hasActiveRelease: false,
        mutationBeforeBuild: false,
        contentSelected: false,
      }),
    ).toEqual([
      'sync',
      'prepare',
      'preflight',
      'migrate',
      'seed',
      'activate',
      'verify',
      'cleanup',
    ]);
  });
});
