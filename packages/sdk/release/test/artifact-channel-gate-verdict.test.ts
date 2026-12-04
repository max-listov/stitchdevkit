import { describe, expect, test } from 'bun:test';
import {
  artifactChannelAction,
  artifactPublicationVerdict,
} from '../src/artifact-channel/verdict.ts';
import { SHA_A, SHA_B } from './artifact-channel-gate-helpers.ts';

describe('artifactPublicationVerdict pure rules', () => {
  test('empty channel passes in both on-activation and manual modes with mode-specific wording', () => {
    const autoVerdict = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '0.1.0',
      published: null,
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(autoVerdict.ok).toBe(true);
    expect(autoVerdict.message).toContain('after activation');

    const manualVerdict = artifactPublicationVerdict({
      label: 'MCP',
      candidateVersion: '0.1.0',
      published: null,
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run mcp:publish',
    });
    expect(manualVerdict.ok).toBe(true);
    expect(manualVerdict.message).toContain('bun run mcp:publish');
  });

  test('candidate older than published or incomparable refuses (red controls)', () => {
    const older = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.1.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(older.ok).toBe(false);
    expect(older.message).toContain('CLI');
    expect(older.message).toContain('1.1.0');
    expect(older.message).toContain('1.2.0');
    expect(older.message).toContain(SHA_A);
    expect(older.message).toContain('version only moves forward');

    const incomparable = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: 'not-a-version',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(incomparable.ok).toBe(false);
    expect(incomparable.message).toContain('not-a-version');
    expect(incomparable.message).toContain('1.2.0');
  });

  test('same-commit equivalence ignores released when published.commit === released.commit', () => {
    // Even if version computation at released differed, published already came from that exact commit.
    const sameCommit = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_A },
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
    });
    expect(sameCommit.ok).toBe(true);

    // Negative control: different commit triggers unpublished deployed check and fails in manual mode.
    const differentCommit = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      probeId: 'cli-delivery',
    });
    expect(differentCommit.ok).toBe(false);
    expect(differentCommit.message).toContain('cli-delivery');
  });

  test('unpublished deployed release self-heals only in on-activation when candidate catches up', () => {
    // on-activation + candidate == released -> passes
    const selfHealEqual = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(selfHealEqual.ok).toBe(true);
    expect(selfHealEqual.message).toContain('1.3.0');
    expect(selfHealEqual.message).toContain('publish itself after activation');

    // on-activation + candidate > released -> passes
    const selfHealNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.4.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(selfHealNewer.ok).toBe(true);

    // on-activation + candidate < released (while candidate >= published) -> refuses
    const cannotHealOlder = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
      probeId: 'cli-probe',
    });
    expect(cannotHealOlder.ok).toBe(false);
    expect(cannotHealOlder.message).toContain('1.3.0');
    expect(cannotHealOlder.message).toContain(SHA_B);
    expect(cannotHealOlder.message).toContain('1.2.0');
    expect(cannotHealOlder.message).toContain(SHA_A);
    expect(cannotHealOlder.message).toContain('cli-probe');
    expect(cannotHealOlder.message).toContain('bun run cli:publish');

    // manual mode + candidate >= released -> still refuses because manual channel cannot self-heal
    const manualBlocked = artifactPublicationVerdict({
      label: 'local MCP',
      candidateVersion: '1.4.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'manual',
      manualRecovery: 'bun run mcp:publish',
    });
    expect(manualBlocked.ok).toBe(false);
    expect(manualBlocked.message).toContain('local MCP');
    expect(manualBlocked.message).toContain('manual publication');
    expect(manualBlocked.message).toContain('bun run mcp:publish');

    // incomparable released version -> refuses
    const badReleased = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: 'bad-ver', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(badReleased.ok).toBe(false);
    expect(badReleased.message).toContain('bad-ver');
  });

  test('same version passes when clean and refuses on shipping source drift (capped at 10 paths)', () => {
    const clean = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      changedSincePublished: [],
      versionFile: 'packages/cli/package.json',
    });
    expect(clean.ok).toBe(true);
    expect(clean.message).toContain('1.2.0');
    expect(clean.message).toContain(SHA_A);

    const thirteenPaths = Array.from(
      { length: 13 },
      (_, index) => `src/file-${index}.ts`,
    );
    const drifted = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      changedSincePublished: thirteenPaths,
      versionFile: 'packages/cli/package.json',
    });
    expect(drifted.ok).toBe(false);
    expect(drifted.message).toContain('src/file-0.ts');
    expect(drifted.message).toContain('src/file-9.ts');
    expect(drifted.message).not.toContain('src/file-10.ts');
    expect(drifted.message).toContain('+3 more');
    expect(drifted.message).toContain('packages/cli/package.json');
  });

  test('newer version passes with mode-specific message', () => {
    const autoNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(autoNewer.ok).toBe(true);
    expect(autoNewer.message).toContain('after activation');

    const manualNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
    });
    expect(manualNewer.ok).toBe(true);
    expect(manualNewer.message).toContain('bun run cli:publish');
  });
});

describe('artifactChannelAction pure rules', () => {
  test('covers all six post-activation decision branches', () => {
    // 1. empty channel -> publish
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.0.0',
        published: null,
        label: 'CLI',
      }).kind,
    ).toBe('publish');

    // 2. same commit -> current
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: '1.0.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');
    // the same commit is the same bytes, whatever version the product now computes for it
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: '1.1.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: 'weird',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');

    // 3. incomparable version -> refuse
    const bad = artifactChannelAction({
      sha: SHA_B,
      deployedVersion: 'weird',
      published: { version: '1.0.0', commit: SHA_A },
    });
    expect(bad.kind).toBe('refuse');
    expect(bad.reason).toContain('weird');

    // 4. older version -> refuse
    const older = artifactChannelAction({
      sha: SHA_B,
      deployedVersion: '0.9.0',
      published: { version: '1.0.0', commit: SHA_A },
    });
    expect(older.kind).toBe('refuse');
    expect(older.reason).toContain('version only moves forward');

    // 5. same version, different commit -> current
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.0.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');

    // 6. newer version -> publish
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.1.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('publish');
  });
});
