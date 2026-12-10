import { afterEach, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bindReleaseProject, defineReleaseProject } from '../src/contract/project.ts';
import { isReleaseRefusal } from '../src/contract/release-refusal.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseProfileImportRefusal } from '../src/release/release-profile-removal.ts';
import {
  type DefineStaticSiteReleaseInput,
  defineStaticSiteRelease,
} from '../src/static-site/static-site-release.ts';
import { portableRepository } from './fixtures/portable-project.ts';

/*
 * What a consumer of the previous DevKit meets first when it updates: its declaration still
 * writes the facts of its node, its runner still passes a release profile, its module still
 * imports the profile reader. Each is one refusal by name, with what replaces it, never a schema
 * error one layer at a time, a usage screen or a missing export.
 */

const tempRoot = temporaryRoots();

afterEach(() => {
  /* The command sets the exit code a CLI would exit with; this process is not that CLI. */
  process.exitCode = 0;
});

const site: DefineStaticSiteReleaseInput['site'] = {
  id: 'landing',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  scripts: { build: 'build' },
  gate: { schemaVersion: 1, commands: ['bun run check'] },
  serving: { root: 'dist' },
  route: { tls: { owner: 'none' } },
  verification: { domain: 'landing.invalid', sitemap: 'sitemap-0.xml' },
};

test('every layer names all the facts of a node it was given, at once', () => {
  const refused = (define: () => unknown) => {
    try {
      define();
    } catch (error) {
      if (!isReleaseRefusal(error)) throw error;
      return error.message;
    }
    throw new Error('the declaration was accepted');
  };
  /*
   * An earlier declaration is data today's types never described, so it is handed over the way an
   * untyped module hands it: through `Reflect.apply` where its shape is not today's.
   */
  const project = {
    ...portableRepository,
    sshHost: 'node',
    repositoryRoot: '/srv/example/repo.git',
    runtimeRoot: '/srv/example',
    environmentFile: '/etc/example/env',
  };
  expect(refused(() => defineReleaseProject(project))).toStartWith(
    'node-fact-in-declaration: sshHost, repositoryRoot, runtimeRoot, environmentFile are facts of the node',
  );
  const staticSite = {
    site,
    project: {
      branch: 'main',
      sshHost: 'node',
      runtimeRoot: '/srv/landing',
      productRelease: { registryFile: '/srv/landing/registry.json' },
    },
  };
  expect(
    refused(() => Reflect.apply(defineStaticSiteRelease, undefined, [staticSite])),
  ).toStartWith(
    'node-fact-in-declaration: project.sshHost, project.runtimeRoot, project.productRelease.registryFile are facts',
  );
  /* Positive control: the same site without them is defined. */
  expect(
    defineStaticSiteRelease({
      site,
      project: { branch: 'main' },
    }).project.id,
  ).toBe('landing');
});

test("the web server that reads a site's files is the node's to name, and a site on a node that names none is refused", () => {
  const reader = { user: 'www-data' };
  const declared = {
    site,
    project: { branch: 'main', deploymentReaders: [reader] },
  };
  expect(() => Reflect.apply(defineStaticSiteRelease, undefined, [declared])).toThrow(
    /node-fact-in-declaration: project\.deploymentReaders is a fact of the node[\s\S]*"webServer": \{ "user": "www-data" \} on Debian\), and the node gives it to each deployment whose files it serves/,
  );
  expect(() =>
    defineReleaseProject(
      Reflect.apply(Object.assign, undefined, [
        {},
        portableRepository,
        { deploymentReaders: [reader] },
      ]),
    ),
  ).toThrow('node-fact-in-declaration: deploymentReaders is a fact of the node');

  const facts = {
    repositoryRoot: '/srv/landing/repo.git',
    environmentFile: '/etc/landing/production.env',
    productReleaseRegistryFile: '/srv/landing/registry.json',
  };
  const { project } = defineStaticSiteRelease({ site, project: { branch: 'main' } });
  /* The node's web server is given to the deployment whose files it serves. */
  expect(
    bindReleaseProject(project, { ...facts, webServer: reader }).deploymentReaders,
  ).toEqual([reader]);
  /* A node that names none refuses the site by name, with the line to write in its profile. */
  expect(() => bindReleaseProject(project, facts)).toThrow(
    /deployment-readers-missing: site is served by the node's web server from the release tree[\s\S]*this node's profile names no web server account[\s\S]*"webServer": \{ "user": "www-data" \} on Debian\) and write it with node-policy write --file node-profile\.json/,
  );
  /* A deployment with no files to serve is given no reader, whatever the node's web server is. */
  expect(
    bindReleaseProject(defineReleaseProject(portableRepository), {
      ...facts,
      webServer: reader,
    }).deploymentReaders,
  ).toEqual([]);
});

test('--profile and --env are refused by name before anything is read or asked', async () => {
  for (const args of [
    ['deploy', '--profile', 'prod.json'],
    ['explain', '--env', 'staging'],
    ['gate', '--local', '--env=dev'],
  ]) {
    const errors: string[] = [];
    let asked = false;
    await runReleaseProjectCommand({
      /* Nothing of the declaration is read before the refusal; a declaration read would throw. */
      declaration: {
        get releaseDeployConfig(): never {
          throw new Error('the declaration was read');
        },
      },
      projectRoot: await tempRoot('profile-options-'),
      args,
      node: {
        askNode: async () => {
          asked = true;
          throw new Error('the node was asked');
        },
      },
      writeError: (text) => errors.push(text),
    });
    expect(asked).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toStartWith(
      `error: release-profile-removed: ${args.filter((arg) => arg.startsWith('--') && arg !== '--local').join(', ')} chose a release profile`,
    );
  }
});

test('a declaration that still imports the profile reader is refused before it is loaded, naming where each field went', () => {
  /* The names are gone from the package (public-surface-is-a-deliberate-list holds the exports), so such a declaration could not even load. */
  const refused = releaseProfileImportRefusal(
    "import { defineReleaseProject, loadReleaseProfile } from 'stitchdevkit/release';\n",
  );
  expect(refused?.message).toStartWith(
    'release-profile-removed: the declaration imports loadReleaseProfile, which read a release profile, and release profiles are gone',
  );
  expect(refused?.message).toContain('devkit bind <environment> --node <ssh alias>');
  expect(
    releaseProfileImportRefusal(
      "import {\n  type ReleaseDeployProfile as Profile,\n} from 'stitchdevkit';\n",
    )?.code,
  ).toBe('release-profile-removed');
  /* Negative controls: the same name from the project's own module, and today's names. */
  expect(
    releaseProfileImportRefusal("import { loadReleaseProfile } from './profile.ts';\n"),
  ).toBeNull();
  expect(
    releaseProfileImportRefusal(
      "import { defineApp, bunApi } from 'stitchdevkit/release';\n",
    ),
  ).toBeNull();
});

test('a key a nested part of the declaration does not know is refused, not dropped', () => {
  for (const patch of [
    {
      commands: {
        ...portableRepository.commands,
        buidl: { executable: 'bun', args: [] },
      },
    },
    { candidate: { identityFiles: ['package.json'], typo: true } },
    {
      processes: [{ ...portableRepository.processes[0], logs: { out: 'x', typo: true } }],
    },
  ]) {
    const typo = { ...portableRepository, ...patch };
    expect(() => Reflect.apply(defineReleaseProject, undefined, [typo])).toThrow(
      'Unrecognized key',
    );
  }
});
