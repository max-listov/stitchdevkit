import { expect, test } from 'bun:test';
import { declaredPortsByVariable } from '../src/deployment/placement.ts';
import { releaseDeployConfigOf } from '../src/release/project-command.ts';
import { defineStaticSiteRelease } from '../src/static-site/static-site-release.ts';

const declared = () =>
  defineStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**', 'public/**', 'package.json', 'bun.lock'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: {
        root: 'dist',
        cleanUrls: true,
        immutablePrefixes: ['/_astro/'],
        notFoundPage: '404.html',
      },
      route: {
        tls: {
          owner: 'external',
          certificateFile: '/etc/letsencrypt/live/landing.invalid/fullchain.pem',
          keyFile: '/etc/letsencrypt/live/landing.invalid/privkey.pem',
        },
      },
      verification: {
        domain: 'landing.invalid',
        sitemap: 'sitemap-0.xml',
        files: ['/og.png'],
      },
    },
    project: {
      branch: 'main',
      sshHost: 'node.invalid',
      runtimeRoot: '/srv/landing',
      environmentFile: '/srv/landing/environment',
    },
  });

test('a site is a dozen lines, and what they make is an ordinary release project that runs nothing', () => {
  const { project, componentGraph } = declared();
  expect(project.processSupervisor.id).toBe('static');
  expect(project.processes).toEqual([]);
  expect(project.runtimeManifest?.targets).toEqual([
    {
      kind: 'static',
      id: 'site',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['site-pages'],
      serving: {
        root: 'dist',
        cleanUrls: true,
        immutablePrefixes: ['/_astro/'],
        notFoundPage: '404.html',
      },
    },
  ]);
  expect(project.runtimeManifest?.routes).toMatchObject([
    { id: 'web', targetId: 'site', pathPrefix: '/', tls: { owner: 'external' } },
  ]);
  /* The probe that asks the node for the site is there without being asked for, after the switch. */
  expect(project.probes.map((probe) => [probe.id, probe.phase])).toEqual([
    ['site-pages', 'post-activation'],
  ]);
  expect(project.repositoryRoot).toBe('/srv/landing/repo.git');
  expect(componentGraph.components).toMatchObject([
    {
      id: 'landing',
      gates: ['landing-check'],
      builds: ['landing-build'],
      outputs: ['dist'],
      processes: [],
    },
  ]);
  expect(componentGraph.universalProbes).toEqual(['site-pages']);
});

test('the runner takes the declaration as it takes an application: one export, no deploy configuration of its own', () => {
  const config = releaseDeployConfigOf(
    { staticSiteRelease: declared() },
    '/work/landing',
  );
  expect(config.project.id).toBe('landing');
  expect(config.runnerEntrypoint).toBe('/work/landing/scripts/release/runner.ts');
  /* One runner releases one project. */
  const both: Parameters<typeof releaseDeployConfigOf>[0] = {
    staticSiteRelease: declared(),
  };
  Reflect.set(both, 'managedApplicationRelease', declared());
  expect(() => releaseDeployConfigOf(both, '/work/landing')).toThrow(
    'exports both managedApplicationRelease and staticSiteRelease',
  );
  expect(() => releaseDeployConfigOf({}, '/work/landing')).toThrow(
    'the release declaration exports none of managedApplicationRelease, staticSiteRelease and releaseDeployConfig',
  );
});

test('a declaration holds no server configuration: the keys are the four properties and nothing else', () => {
  const withDirective = () =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        serving: { root: 'dist', ...{ nginx: 'add_header X-Frame-Options DENY;' } },
      },
    });
  expect(withDirective).toThrow('Unrecognized key');
  const withUnsafePrefix = () =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        serving: {
          root: 'dist',
          immutablePrefixes: ['/_astro/ { return 200; } location /x/'],
        },
      },
    });
  expect(withUnsafePrefix).toThrow('route path prefix must be an absolute path');
});

function declaredInput(): Parameters<typeof defineStaticSiteRelease>[0] {
  return {
    site: {
      id: 'landing',
      inputs: ['src/**'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: { root: 'dist' },
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: {
      branch: 'main',
      sshHost: 'node.invalid',
      runtimeRoot: '/srv/landing',
      environmentFile: '/srv/landing/environment',
    },
  };
}

test('a site with a role and no port is a placement only of files: for a role that runs it is half of one', () => {
  const { project } = declared();
  const placement = (target: string) => ({
    project,
    environment: 'production',
    placements: [
      { domain: 'landing.invalid', environment: 'production', target, port: null },
    ],
  });
  expect([...declaredPortsByVariable(placement('site'))]).toEqual([]);
  expect(() => declaredPortsByVariable(placement('typo'))).toThrow(
    'runtime-placement-incomplete: the passport places landing.invalid on typo in production and names no port, and typo is not a target of files in this release',
  );
});

/*
 * The gates of a site are its `.devkit/gate.json`, the one declaration the repository keeps of
 * them. The declaration named `check` and `test` beside it, the file named `lint` too, and the
 * release ran two of the three.
 */
test('every command of the gate declaration is a gate of the release, in its order', () => {
  /* As an imported JSON file reads to TypeScript: its literals widened. */
  const imported: { schemaVersion: number; commands: string[] } = {
    schemaVersion: 1,
    commands: ['bun run check', 'bun run lint', 'bun run test'],
  };
  const { project, componentGraph } = defineStaticSiteRelease({
    ...declaredInput(),
    site: { ...declaredInput().site, gate: imported },
  });
  expect(Object.keys(project.componentCommands?.gates ?? {})).toEqual([
    'landing-check',
    'landing-lint',
    'landing-test',
  ]);
  expect(project.componentCommands?.gates['landing-lint']).toMatchObject({
    executable: 'bun',
    args: ['run', 'lint'],
    phase: 'validate',
  });
  expect(componentGraph.components[0]?.gates).toEqual([
    'landing-check',
    'landing-lint',
    'landing-test',
  ]);
  /* A command that is not a script of the package is not a step a release can plan on two machines. */
  expect(() =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        gate: {
          schemaVersion: 1,
          commands: ['bun run check && bunx prettier --check .'],
        },
      },
    }),
  ).toThrow('gate-command-unsupported');
  expect(() =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        gate: { schemaVersion: 2, commands: ['bun run check'] },
      },
    }),
  ).toThrow();
});

/*
 * A `package.json` script is often named `lint:biome` or `typeCheck`, and a gate id is made of
 * lowercase letters, digits and dashes. The id is the script's name in those letters; the step
 * still runs the script by its own name, and two commands that would share an id are refused.
 */
test('a script named with a colon or capitals is a gate, and two commands of one id are refused', () => {
  const { project } = defineStaticSiteRelease({
    ...declaredInput(),
    site: {
      ...declaredInput().site,
      gate: { schemaVersion: 1, commands: ['bun run lint:biome', 'bun run typeCheck'] },
    },
  });
  expect(project.componentCommands?.gates).toMatchObject({
    'landing-lint-biome': { args: ['run', 'lint:biome'] },
    'landing-typecheck': { args: ['run', 'typeCheck'] },
  });
  expect(() =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        gate: {
          schemaVersion: 1,
          commands: ['bun run lint:biome', 'bun run lint-biome'],
        },
      },
    }),
  ).toThrow(
    'gate-command-repeated: .devkit/gate.json names the gate landing-lint-biome twice, the second time as bun run lint-biome',
  );
});

test('a static site accepts productRelease with CalVer in root package.json and derives shippingPaths from site.inputs', () => {
  const { project } = defineStaticSiteRelease({
    ...declaredInput(),
    site: {
      ...declaredInput().site,
      inputs: ['src/**', 'public/**', 'package.json', 'bun.lock'],
    },
    project: {
      ...declaredInput().project,
      productRelease: {
        unit: {
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
      },
    },
  });
  expect(project.productRelease).toEqual({
    target: 'production',
    registryFile: '/srv/landing/state/runtime/product-release-registry.json',
    unit: {
      id: 'landing',
      kind: 'application',
      manifest: 'package.json',
      tagPrefix: 'v',
      changelog: 'CHANGELOG.md',
      shippingPaths: ['src', 'public', 'package.json', 'bun.lock'],
      targets: ['production'],
      members: [],
      versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
    },
  });

  /* A mid-path glob cannot be mapped to a literal shippingPath without an explicit list. */
  expect(() =>
    defineStaticSiteRelease({
      ...declaredInput(),
      site: {
        ...declaredInput().site,
        inputs: ['src/*/index.ts'],
      },
      project: {
        ...declaredInput().project,
        productRelease: {
          unit: {
            versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          },
        },
      },
    }),
  ).toThrow('static-site-product-shipping-paths-required');
});
