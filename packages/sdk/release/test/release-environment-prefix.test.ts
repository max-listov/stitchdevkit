import { describe, expect, test } from 'bun:test';
import {
  CANONICAL_RELEASE_ENV_NAMES,
  CANONICAL_RELEASE_ENV_PREFIX,
  readObservedReleaseBinding,
} from '../src/contract/release-environment-prefix.ts';

describe('release-environment-prefix', () => {
  test('declares canonical DEVKIT_RELEASE_* names', () => {
    expect(CANONICAL_RELEASE_ENV_NAMES).toEqual({
      prefix: CANONICAL_RELEASE_ENV_PREFIX,
      sha: 'DEVKIT_RELEASE_SHA',
      root: 'DEVKIT_RELEASE_ROOT',
      stateRoot: 'DEVKIT_RELEASE_STATE_ROOT',
      identityFile: 'DEVKIT_RELEASE_IDENTITY_FILE',
      gateHandoffDir: 'DEVKIT_RELEASE_GATE_HANDOFF_DIR',
      all: [
        'DEVKIT_RELEASE_SHA',
        'DEVKIT_RELEASE_ROOT',
        'DEVKIT_RELEASE_STATE_ROOT',
        'DEVKIT_RELEASE_IDENTITY_FILE',
        'DEVKIT_RELEASE_GATE_HANDOFF_DIR',
      ],
    });
  });

  test('reads canonical bindings and ignores invalid or non-canonical ones', () => {
    const sha = 'a'.repeat(40);
    expect(
      readObservedReleaseBinding({
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: '/srv/app/releases/a',
        DEVKIT_RELEASE_STATE_ROOT: '/srv/app/state',
      }),
    ).toEqual({
      sha,
      releaseRoot: '/srv/app/releases/a',
      stateRoot: '/srv/app/state',
    });

    expect(
      readObservedReleaseBinding({
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: '/srv/app/releases/a',
        DEVKIT_RELEASE_STATE_ROOT: 'relative/state',
      }),
    ).toEqual({
      sha,
      releaseRoot: '/srv/app/releases/a',
    });

    expect(
      readObservedReleaseBinding({
        LEGACY_RELEASE_SHA: sha,
        LEGACY_RELEASE_ROOT: '/srv/app/releases/a',
      }),
    ).toBeNull();

    expect(
      readObservedReleaseBinding({
        DEVKIT_RELEASE_SHA: 'not-a-sha',
        DEVKIT_RELEASE_ROOT: '/srv/app/releases/a',
      }),
    ).toBeNull();

    expect(
      readObservedReleaseBinding({
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: 'relative/root',
      }),
    ).toBeNull();
  });
});
