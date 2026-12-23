import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { biomeProfileRules } from '../src/biome-profile.ts';
import {
  describePolicyProblem,
  inspectMaterialisedPolicy,
  inspectPolicyConfiguration,
} from '../src/policy-config.ts';
import {
  adoptedRules,
  deferredRules,
  type PolicyDeclaration,
  readPolicyDeclaration,
  ruleCoverageProblems,
} from '../src/policy-declaration.ts';
import {
  materialisePolicy,
  packagePluginNames,
  packagePluginPath,
  templateNames,
} from '../src/policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../src/policy-restricted-imports.ts';

const PACKAGE_ROOT = resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

/**
 * A project whose declaration says what this test needs it to say.
 *
 * The fixtures name rule deferrals and boundaries because that is what they
 * exercise; the document those live in states a whole repository, so the helper
 * puts them in their section and supplies the identity every declaration
 * carries.
 */
async function project(
  policy: { biomeProfile?: unknown; deferred?: unknown; boundaries?: unknown } | null,
) {
  const root = await tempRoot('devkit-policy-');
  const shape = policy;
  const declared =
    shape !== null && typeof shape === 'object'
      ? {
          schemaVersion: 1,
          identity: { repositoryId: 'owner/fixture' },
          rules: {
            biomeProfile: shape.biomeProfile ?? 'strict',
            ...(shape.deferred === undefined ? {} : { deferred: shape.deferred }),
            ...(shape.boundaries === undefined ? {} : { boundaries: shape.boundaries }),
          },
        }
      : policy;
  await writeFile(join(root, '.passport.json'), JSON.stringify(declared));
  return root;
}

const NONE_DEFERRED: PolicyDeclaration['deferred'] = {};

/** The plugins a project lists: its own parametrised rules from its directory and the rest from the package. */
function pluginList(
  declaration: PolicyDeclaration,
  materialised: Map<string, string>,
  directory = './.devkit/plugins',
): string[] {
  return [
    ...[...materialised.keys()].map((name) => `${directory}/${name}`),
    ...packagePluginNames({ declaration, packageRoot: PACKAGE_ROOT }).map(
      packagePluginPath,
    ),
  ];
}

const FULL = {
  biomeProfile: 'strict',
  deferred: NONE_DEFERRED,
  boundaries: {
    uiPrimitives: ['packages/ui', 'src/components/ui'],
    mcpAdapter: ['src/adapters/mcp'],
    apiPathPrefix: '/api',
  },
};

describe('policy declaration', () => {
  test('names what to declare when the file is absent', async () => {
    const root = await tempRoot('devkit-policy-');
    await expect(readPolicyDeclaration(root)).rejects.toThrow(
      /Declare rules.biomeProfile/,
    );
  });

  test('refuses an unknown boundary instead of ignoring it', async () => {
    const root = await project({
      deferred: NONE_DEFERRED,
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null, ui: ['x'] },
    });
    await expect(readPolicyDeclaration(root)).rejects.toThrow(
      /is not a repository declaration/,
    );
  });
});

describe('policy materialisation', () => {
  test('writes the declared directories into the rules and nothing else', async () => {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });

    const inlineStyle = materialised.get('no-native-inline-style.grit') ?? '';
    const primitives = materialised.get('no-raw-ui-primitives.grit') ?? '';
    const stitchkit = materialised.get('stitchkit-consumer-contract.grit') ?? '';

    for (const rule of [inlineStyle, primitives, stitchkit]) {
      expect(rule).not.toContain('%%boundary');
      expect(rule).not.toContain('%%block');
    }
    /* Both rules receive the one boundary, written identically. */
    expect(inlineStyle).toContain('packages/ui|src/components/ui');
    expect(primitives).toContain('packages/ui|src/components/ui');
    expect(stitchkit).toContain('src/adapters/mcp');
    expect(stitchkit).toContain('/api');
  });

  test('a boundary a project does not have leaves no clause behind', async () => {
    const root = await project({
      deferred: NONE_DEFERRED,
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
    });
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });

    const primitives = materialised.get('no-raw-ui-primitives.grit') ?? '';
    const stitchkit = materialised.get('stitchkit-consumer-contract.grit') ?? '';
    /* An empty alternation would have matched every path and disabled the rule. */
    expect(primitives).not.toContain('$filename');
    expect(primitives).toContain('register_diagnostic');
    /* The rule about an API this project does not serve is not materialised. */
    expect(stitchkit).not.toContain('rawApiCall');
    expect(stitchkit).toContain('defineContract');
  });

  test('no shipped template carries a consumer path or alias', () => {
    const templates = materialisePolicy({
      declaration: {
        biomeProfile: 'strict',
        deferred: NONE_DEFERRED,
        boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
      },
      packageRoot: PACKAGE_ROOT,
    });
    for (const [name, content] of templates) {
      for (const guess of ['components/ui', 'packages/ui', 'adapters/mcp', '@/']) {
        expect(`${name}:${content.includes(guess)}`).toBe(`${name}:false`);
      }
    }
  });
});

describe('policy activation', () => {
  test('strict carries every mandatory core rule', () => {
    const strict = new Set(biomeProfileRules(PACKAGE_ROOT, 'strict'));
    /* Its recommended preset runs this one by itself where the package depends on React. */
    expect(strict.has('preset:recommended')).toBeTrue();
    strict.add('correctness/useHookAtTopLevel');
    for (const rule of biomeProfileRules(PACKAGE_ROOT, 'core')) {
      if (!rule.startsWith('preset:')) expect(strict.has(rule)).toBeTrue();
    }
  });

  test('names the preset, the missing rule and a hand-edited rule', async () => {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const pluginDirectory = join(root, '.devkit/plugins');
    await mkdir(pluginDirectory, { recursive: true });
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    for (const [name, content] of materialised) {
      await writeFile(join(pluginDirectory, name), content);
    }

    /* Both halves: the preset and the configured rule a plugin cannot express. */
    await writeFile(
      join(pluginDirectory, RESTRICTED_IMPORTS_FILE),
      renderRestrictedImports(declaration),
    );
    const complete = {
      extends: [
        'stitchdevkit/quality/biome',
        `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
      ],
      plugins: pluginList(declaration, materialised),
    };
    await writeFile(join(root, 'biome.json'), JSON.stringify(complete));
    expect(
      inspectPolicyConfiguration({
        configPath: join(root, 'biome.json'),
        declaration,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toEqual([]);
    expect(
      inspectMaterialisedPolicy({
        declaration,
        pluginDirectory,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toEqual([]);

    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [],
        plugins: complete.plugins.filter((path) => !path.includes('no-sparkles')),
      }),
    );
    const problems = inspectPolicyConfiguration({
      configPath: join(root, 'biome.json'),
      declaration,
      packageRoot: PACKAGE_ROOT,
    });
    expect(problems).toContainEqual({
      kind: 'missing-preset',
      preset: 'stitchdevkit/quality/biome',
    });
    expect(problems).toContainEqual({
      kind: 'missing-plugin',
      plugin: 'no-sparkles.grit',
    });

    await writeFile(
      join(pluginDirectory, 'no-raw-ui-primitives.grit'),
      '// hand edited\n',
    );
    expect(
      inspectMaterialisedPolicy({
        declaration,
        pluginDirectory,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toEqual([{ kind: 'stale-plugin', plugin: 'no-raw-ui-primitives.grit' }]);

    /* A copy of a rule the package already provides is a leftover, not a hand edit of anything. */
    await writeFile(join(pluginDirectory, 'no-sparkles.grit'), '// copy\n');
    expect(
      inspectMaterialisedPolicy({
        declaration,
        pluginDirectory,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toContainEqual({ kind: 'unexpected-plugin', plugin: 'no-sparkles.grit' });
  });

  test('core is independently adoptable and its mandatory rules cannot be disabled', async () => {
    const root = await project({ ...FULL, biomeProfile: 'core' });
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    const plugins = pluginList(declaration, materialised);
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome-core',
          `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
        ],
        plugins,
      }),
    );
    expect(
      inspectPolicyConfiguration({
        configPath: join(root, 'biome.json'),
        declaration,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toEqual([]);

    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome-core',
          `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
        ],
        plugins,
        linter: { rules: { style: { useImportsFirst: 'off' } } },
      }),
    );
    expect(
      inspectPolicyConfiguration({
        configPath: join(root, 'biome.json'),
        declaration,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toContainEqual({
      kind: 'disabled-core-rule',
      rule: 'style/useImportsFirst',
      configPath: join(root, 'biome.json'),
    });
  });

  test('a stronger config is still drift when the passport declares core', async () => {
    const root = await project({ ...FULL, biomeProfile: 'core' });
    const declaration = await readPolicyDeclaration(root);
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({ extends: ['stitchdevkit/quality/biome'], plugins: [] }),
    );
    expect(
      inspectPolicyConfiguration({
        configPath: join(root, 'biome.json'),
        declaration,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toContainEqual({ kind: 'wrong-profile', declared: 'core', active: 'strict' });
  });
});

describe('a plugin with a scope', () => {
  async function configured(scope: string[]) {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    const plugins = pluginList(declaration, materialised).map((entry) =>
      entry === packagePluginPath('no-type-assertions.grit')
        ? { path: entry, includes: scope }
        : entry,
    );
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome',
          `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
        ],
        plugins,
      }),
    );
    return inspectPolicyConfiguration({
      configPath: join(root, 'biome.json'),
      declaration,
      packageRoot: PACKAGE_ROOT,
    });
  }

  test('that leaves tests out is declared, not missing', async () => {
    expect(await configured(['**', '!**/*.test.ts'])).toEqual([]);
  });

  test('that leaves out anything but tests is the rule switched off, whatever directory it names', async () => {
    for (const exclusion of ['!src/**', '!lib/**', '!packages/backend/**', '!**']) {
      expect(await configured(['**', exclusion])).toContainEqual({
        kind: 'plugin-excludes-product',
        plugin: 'no-type-assertions.grit',
        pattern: exclusion,
      });
    }
  });

  test('that is limited to a part of a monorepo and leaves tests out is still scoped, not switched off', async () => {
    expect(await configured(['packages/**', '!**/*.test.ts', '!**/test/**'])).toEqual([]);
  });

  test('whose positive patterns reach only tests or no product path runs nowhere', async () => {
    for (const [pattern, scope] of [
      ['test/**', ['test/**']],
      ['nothing/**', ['nothing/**', '!**/*.test.ts']],
    ] satisfies [string, string[]][]) {
      expect(await configured(scope)).toContainEqual({
        kind: 'plugin-excludes-product',
        plugin: 'no-type-assertions.grit',
        pattern,
      });
    }
  });

  test('that names no file runs nowhere', async () => {
    expect(await configured([])).toContainEqual({
      kind: 'plugin-excludes-product',
      plugin: 'no-type-assertions.grit',
      pattern: '(no files)',
    });
  });
});

describe('rule deferral', () => {
  test('every shipped rule applies unless the declaration defers it', async () => {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const shipped = templateNames(PACKAGE_ROOT);
    expect(adoptedRules(declaration, shipped)).toEqual(shipped);
    expect(deferredRules(declaration)).toEqual([]);
  });

  test('a name this suite does not ship is a typo that would defer nothing', () => {
    const problems = ruleCoverageProblems(
      {
        biomeProfile: 'strict',
        deferred: { 'no-sparkle.grit': 'typo' },
        boundaries: FULL.boundaries,
      },
      templateNames(PACKAGE_ROOT),
    );
    expect(problems).toEqual(['no-sparkle.grit is not a rule this suite ships']);
  });

  /**
   * A refusal that names the problem and not the fix costs a trip into this
   * package's source to learn one line — and the line depends on where the
   * project keeps its materialised rules, which this package can read rather
   * than assume.
   */
  test("the refusal names the exact line, in this project's own layout", async () => {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: ['stitchdevkit/quality/biome'],
        plugins: pluginList(declaration, materialised, './tools/policy'),
      }),
    );

    const problems = inspectPolicyConfiguration({
      configPath: join(root, 'biome.json'),
      declaration,
      packageRoot: PACKAGE_ROOT,
    });

    const missing = problems.map((problem) => describePolicyProblem(problem));
    expect(missing.join('\n')).toContain('"./tools/policy/restricted-imports.json"');
  });

  test('deferring demands a reason and removes the rule from the policy', async () => {
    const withoutReason = await project({
      deferred: { 'no-sparkles.grit': '' },
      boundaries: FULL.boundaries,
    });
    await expect(readPolicyDeclaration(withoutReason)).rejects.toThrow(
      /is not a repository declaration/,
    );

    const root = await project({
      deferred: { 'no-sparkles.grit': 'icon audit is a separate task' },
      boundaries: FULL.boundaries,
    });
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    expect(packagePluginNames({ declaration, packageRoot: PACKAGE_ROOT })).not.toContain(
      'no-sparkles.grit',
    );
    expect(deferredRules(declaration)).toEqual(['no-sparkles.grit']);

    /* Listing a deferred rule anyway is the config and the declaration
     * contradicting each other, and the config would win silently. */
    const pluginDirectory = join(root, '.devkit/plugins');
    await mkdir(pluginDirectory, { recursive: true });
    for (const [name, content] of materialised) {
      await writeFile(join(pluginDirectory, name), content);
    }
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome',
          `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
        ],
        plugins: [
          ...pluginList(declaration, materialised),
          packagePluginPath('no-sparkles.grit'),
        ],
      }),
    );
    expect(
      inspectPolicyConfiguration({
        configPath: join(root, 'biome.json'),
        declaration,
        packageRoot: PACKAGE_ROOT,
      }),
    ).toEqual([{ kind: 'deferred-plugin-declared', plugin: 'no-sparkles.grit' }]);
  });
});

describe('a ban written into the repository’s own configuration', () => {
  async function inspected(biome: object) {
    const root = await project(FULL);
    const declaration = await readPolicyDeclaration(root);
    const materialised = materialisePolicy({ declaration, packageRoot: PACKAGE_ROOT });
    const pluginDirectory = join(root, '.devkit/plugins');
    await mkdir(pluginDirectory, { recursive: true });
    await writeFile(
      join(pluginDirectory, RESTRICTED_IMPORTS_FILE),
      renderRestrictedImports(declaration),
    );
    await writeFile(
      join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome',
          `./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`,
        ],
        plugins: pluginList(declaration, materialised),
        ...biome,
      }),
    );
    return inspectPolicyConfiguration({
      configPath: join(root, 'biome.json'),
      declaration,
      packageRoot: PACKAGE_ROOT,
    });
  }

  test('replaces the bans of the materialised file in its files, and says so', async () => {
    const problems = await inspected({
      overrides: [
        {
          includes: ['packages/**'],
          linter: {
            rules: {
              style: {
                noRestrictedImports: {
                  level: 'error',
                  options: { patterns: [{ group: ['**/shared/src/**'] }] },
                },
              },
            },
          },
        },
      ],
    });
    expect(problems).toContainEqual({
      kind: 'restricted-imports-overridden',
      configPath: expect.stringContaining('biome.json'),
      includes: ['packages/**'],
    });
  });

  test('is fine for any other rule an override sets', async () => {
    const problems = await inspected({
      overrides: [
        {
          includes: ['scripts/**'],
          linter: { rules: { style: { noNonNullAssertion: 'off' } } },
        },
      ],
    });
    expect(problems.filter((p) => p.kind === 'restricted-imports-overridden')).toEqual(
      [],
    );
  });
});
