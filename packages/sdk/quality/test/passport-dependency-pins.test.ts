import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  classifyQualityPassportText,
  inspectQualityPassport,
} from '../../src/doctor-project-checks.ts';
import { validatePassportDependencyPins } from '../src/passport-dependencies.ts';
import {
  DependenciesPolicySchema,
  DependencyPinKeySchema,
  DependencyPinSchema,
  parseDependencyPinKey,
} from '../src/passport-rules-schema.ts';
import {
  PASSPORT_FILE,
  PassportCatalogSchema,
  PassportSchema,
} from '../src/passport-schema.ts';
import { evaluateQuality } from '../src/verdict.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

async function writeTree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('passport-dep-pins-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

describe('rules.dependencies.pin Zod schema', () => {
  test('accepts valid global and workspace-scoped keys and concrete SemVer ranges', () => {
    for (const key of [
      'tailwindcss',
      'react-native',
      '@react-native-masked-view/masked-view',
      'packages/frontend:tailwindcss',
      'apps/mobile:@scope/pkg.name_1',
    ]) {
      expect(DependencyPinKeySchema.safeParse(key).success).toBe(true);
    }

    expect(parseDependencyPinKey('tailwindcss')).toEqual({
      workspace: null,
      packageName: 'tailwindcss',
    });
    expect(parseDependencyPinKey('packages/frontend:@scope/ui-kit')).toEqual({
      workspace: 'packages/frontend',
      packageName: '@scope/ui-kit',
    });

    for (const range of [
      '^3.4.19',
      '~2.6.2',
      '0.3.2',
      '>=1.0.0 <2.0.0',
      '3.4.x',
      '3.x',
      '1.0.0 - 2.0.0',
      '^3.4.19 || ^4.0.0',
      '1.2.3-rc.1',
    ]) {
      expect(
        DependencyPinSchema.safeParse({
          range,
          reason: 'Pinned for compatibility',
        }).success,
      ).toBe(true);
    }

    const passport = {
      schemaVersion: 1,
      identity: { repositoryId: 'example/app' },
      rules: {
        dependencies: {
          pin: {
            tailwindcss: {
              range: '^3.4.19',
              reason: 'NativeWind v4 requires Tailwind v3',
            },
            'packages/frontend:@scope/widget': {
              range: '0.3.2',
              reason: 'Patch release pinned pending upstream fix',
            },
          },
        },
      },
    };
    expect(PassportSchema.safeParse(passport).success).toBe(true);
    expect(PassportCatalogSchema.safeParse(passport).success).toBe(true);
  });

  test('refuses malformed pin keys, non-SemVer ranges, empty reasons and unknown keys', () => {
    for (const badKey of [
      '',
      '../bad:pkg',
      '/abs:pkg',
      'packages/app/:pkg',
      'packages/./app:pkg',
      'packages/a\\b:pkg',
      'packages/a:b:pkg',
      ':pkg',
      'packages/app:',
      'UpperCasePkg',
      '@scope/',
      '.hidden',
    ]) {
      expect(DependencyPinKeySchema.safeParse(badKey).success).toBe(false);
    }

    for (const badRange of [
      '',
      '   ',
      ' ^3.4.19 ',
      'workspace:*',
      'latest',
      'next',
      '*',
      'x',
      'X',
      '>=*',
      'file:../pkg',
      'link:../pkg',
      'http://example.com/pkg.tgz',
      'https://example.com/pkg.tgz',
      'git+https://example.com/repo.git',
      '1.0.0 ||',
      '3.x.1',
    ]) {
      expect(
        DependencyPinSchema.safeParse({
          range: badRange,
          reason: 'Valid reason',
        }).success,
      ).toBe(false);
    }

    expect(DependencyPinSchema.safeParse({ range: '^3.4.19', reason: '' }).success).toBe(
      false,
    );
    expect(
      DependencyPinSchema.safeParse({ range: '^3.4.19', reason: '   ' }).success,
    ).toBe(false);
    expect(
      DependencyPinSchema.safeParse({
        range: '^3.4.19',
        reason: 'Valid',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      DependenciesPolicySchema.safeParse({
        pin: {},
        unexpected: true,
      }).success,
    ).toBe(false);
  });
});

describe('validatePassportDependencyPins filesystem checks', () => {
  test('accepts global pins present in root or workspace manifests across all four dependency sections', async () => {
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-mono',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { zod: '^4.6.7' },
        devDependencies: { typescript: '5.9.0' },
      }),
      'packages/frontend/package.json': JSON.stringify({
        name: '@example/frontend',
        private: true,
        optionalDependencies: { fsevents: '2.3.3' },
        peerDependencies: { react: '^19.0.0' },
        dependencies: { tailwindcss: '^3.4.19' },
      }),
    });

    const violations = await validatePassportDependencyPins(root, {
      dependencies: {
        pin: {
          zod: { range: '^4.6.7', reason: 'Root dependency' },
          typescript: { range: '5.9.0', reason: 'Root devDependency' },
          fsevents: { range: '2.3.3', reason: 'Workspace optionalDependency' },
          react: { range: '^19.0.0', reason: 'Workspace peerDependency' },
          'packages/frontend:tailwindcss': {
            range: '^3.4.19',
            reason: 'Workspace dependency',
          },
        },
      },
    });
    expect(violations).toEqual([]);
  });

  test('reports missing workspace directory, missing manifest, undeclared package and symlink escape', async () => {
    const outside = await tempRoot('passport-dep-pins-outside-');
    await writeFile(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'outside', dependencies: { tailwindcss: '^3.4.19' } }),
    );
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-mono',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { zod: '^4.6.7' },
      }),
      'packages/empty-dir/README.md': '# No manifest\n',
      'packages/frontend/package.json': JSON.stringify({
        name: '@example/frontend',
        private: true,
        dependencies: { react: '^19.0.0' },
      }),
    });
    await symlink(outside, path.join(root, 'packages/escaped'));

    const violations = await validatePassportDependencyPins(root, {
      dependencies: {
        pin: {
          'nonexistent-pkg': { range: '^1.0.0', reason: 'Stale global pin' },
          'packages/missing:react': { range: '^19.0.0', reason: 'Missing dir' },
          'packages/empty-dir:react': {
            range: '^19.0.0',
            reason: 'Missing package.json',
          },
          'packages/frontend:tailwindcss': {
            range: '^3.4.19',
            reason: 'Not declared in frontend',
          },
          'packages/escaped:tailwindcss': {
            range: '^3.4.19',
            reason: 'Symlink escape',
          },
        },
      },
    });

    expect(violations.map((v) => ({ code: v.code, key: v.key }))).toEqual([
      { code: 'pinned-package-not-declared', key: 'nonexistent-pkg' },
      { code: 'missing-workspace-manifest', key: 'packages/empty-dir:react' },
      { code: 'workspace-path-escapes-root', key: 'packages/escaped:tailwindcss' },
      { code: 'pinned-package-not-declared', key: 'packages/frontend:tailwindcss' },
      { code: 'missing-workspace-directory', key: 'packages/missing:react' },
    ]);
  });

  test('refuses intermediate-directory symlink escape and root-alias symlink escape', async () => {
    const outside = await tempRoot('passport-dep-pins-outside-nested-');
    await mkdir(path.join(outside, 'web'), { recursive: true });
    await writeFile(
      path.join(outside, 'web/package.json'),
      JSON.stringify({
        name: '@outside/web',
        private: true,
        dependencies: { tailwindcss: '^3.4.19' },
      }),
    );
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-mono',
        private: true,
        dependencies: { zod: '^4.6.7' },
      }),
    });
    await symlink(outside, path.join(root, 'packages'));
    await symlink(root, path.join(root, 'self-link'));

    const violations = await validatePassportDependencyPins(root, {
      dependencies: {
        pin: {
          'packages/web:tailwindcss': {
            range: '^3.4.19',
            reason: 'Intermediate symlink escape',
          },
          'self-link:zod': {
            range: '^4.6.7',
            reason: 'Root-alias symlink escape',
          },
        },
      },
    });

    expect(violations.map((v) => ({ code: v.code, key: v.key }))).toEqual([
      { code: 'workspace-path-escapes-root', key: 'packages/web:tailwindcss' },
      { code: 'workspace-path-escapes-root', key: 'self-link:zod' },
    ]);
  });
});

describe('evaluateQuality and devkit-doctor integration', () => {
  test('evaluateQuality enforces rules.dependencies.pin against manifests on disk', async () => {
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-app',
        dependencies: { tailwindcss: '^3.4.19' },
      }),
      'src/index.ts': 'console.log(true);\n',
      [PASSPORT_FILE]: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          dependencies: {
            pin: {
              tailwindcss: {
                range: '^3.4.19',
                reason: 'Pinned to v3 line',
              },
            },
          },
        },
      }),
    });
    await typecheckedBy(root, ['src/**/*.ts']);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'init');

    const passing = await evaluateQuality({ root });
    expect(passing.blockingFindings).toEqual([]);

    await writeFile(
      path.join(root, PASSPORT_FILE),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          dependencies: {
            pin: {
              'packages/ghost:tailwindcss': {
                range: '^3.4.19',
                reason: 'Ghost workspace',
              },
            },
          },
        },
      }),
    );
    await expect(evaluateQuality({ root })).rejects.toThrow(
      /rules\.dependencies\.pin validation failed[\s\S]*packages\/ghost/,
    );
  });

  test('devkit-doctor preserves minimal identity passport when rules has only dependencies and refuses invalid pins', async () => {
    const minimalWithPins = await writeTree({
      'package.json': JSON.stringify({
        name: 'client-app',
        dependencies: { tailwindcss: '^3.4.19' },
      }),
      [PASSPORT_FILE]: JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/client-app',
          project: 'client-app',
          productName: 'Example Client App',
        },
        presentation: {
          version: 1,
          icon: 'heroicons:building-office-2',
          asset: 'assets/brand/avatar.webp',
        },
        rules: {
          dependencies: {
            pin: {
              tailwindcss: {
                range: '^3.4.19',
                reason: 'NativeWind v4 requires Tailwind v3',
              },
            },
          },
        },
      }),
    });

    const minimalResult = await inspectQualityPassport(minimalWithPins);
    expect(minimalResult.minimalIdentityPassport).toBe(true);
    expect(minimalResult.check).toMatchObject({
      id: 'quality-passport',
      status: 'passed',
      blocking: true,
    });
    expect(minimalResult.check?.detail).toContain(
      'minimal identity/presentation passport',
    );

    /* Removing the pinned package from package.json causes doctor to fail blocking with the pin violation. */
    await writeFile(
      path.join(minimalWithPins, 'package.json'),
      JSON.stringify({ name: 'client-app', dependencies: {} }),
    );
    const missingDepResult = await inspectQualityPassport(minimalWithPins);
    expect(missingDepResult.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
    expect(missingDepResult.check?.detail).toContain('tailwindcss');

    /* Invalid rules.dependencies in a minimal passport fails schema check. */
    const badMinimal = classifyQualityPassportText(
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/client-app' },
        rules: {
          dependencies: {
            pin: {
              '../bad:pkg': { range: 'latest', reason: '' },
            },
          },
        },
      }),
    );
    expect(badMinimal.minimalIdentityPassport).toBe(false);
    expect(badMinimal.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
    expect(badMinimal.check?.detail).toContain('rules.dependencies.pin');

    /* Invalid rules.dependencies in a full passport with rules.scan.roots is NOT silently ignored. */
    const badFull = classifyQualityPassportText(
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          dependencies: {
            pin: {
              tailwindcss: { range: 'workspace:*', reason: 'Invalid range' },
            },
          },
        },
      }),
    );
    expect(badFull.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
    expect(badFull.check?.detail).toContain('rules.dependencies.pin.tailwindcss.range');

    /* Valid full passport with missing workspace pin fails inspectQualityPassport on disk. */
    const fullMissingPin = await writeTree({
      'package.json': JSON.stringify({ name: 'example-app', dependencies: {} }),
      [PASSPORT_FILE]: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          dependencies: {
            pin: {
              'packages/web:tailwindcss': {
                range: '^3.4.19',
                reason: 'Pinned for web',
              },
            },
          },
        },
      }),
    });
    const fullDiskCheck = await inspectQualityPassport(fullMissingPin);
    expect(fullDiskCheck.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
    expect(fullDiskCheck.check?.detail).toContain('packages/web');

    /* Negative control: own-private passport with only rules.dependencies still requires rules.scan.roots. */
    const ownPrivateOnlyDeps = classifyQualityPassportText(
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/internal', policy: 'own-private' },
        rules: {
          dependencies: {
            pin: {
              tailwindcss: { range: '^3.4.19', reason: 'Pinned' },
            },
          },
        },
      }),
    );
    expect(ownPrivateOnlyDeps.minimalIdentityPassport).toBe(false);
    expect(ownPrivateOnlyDeps.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
    expect(ownPrivateOnlyDeps.check?.detail).toContain('rules.scan.roots');
  });
});
