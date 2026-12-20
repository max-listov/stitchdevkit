import { describe, expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectEnvVariable } from 'stitchkit/declaration';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { declaredEnvNamesOf } from '../src/cli/env.ts';
import { parseDeclaredEnvironment } from '../src/contract/declared-environment.ts';
import {
  declaredEnvironmentProblems,
  undeclaredReleaseRequirements,
} from '../src/contract/declared-environment-values.ts';
import {
  deploymentSuppliedEnvironmentNames,
  ENGINE_RESERVED_ENVIRONMENT_NAMES,
} from '../src/contract/deployment-environment-names.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  assertPrivateEnvironmentAdmitted,
  environmentReadDifferently,
  readDeclaredEnvironmentAtSha,
} from '../src/engine/private-environment-admission.ts';
import { runRelease } from '../src/engine/release.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const CANARY = 'CANARY_VALUE_NEVER_PRINTED_4471';

/** A project declaration (`stitchkit/declaration`, schema 2) with one listening role. */
function projectDeclaration(variables: readonly ProjectEnvVariable[]): string {
  return JSON.stringify({
    schemaVersion: 2,
    kind: 'application',
    identity: { slug: 'fixture', name: 'Fixture', description: { en: 'Fixture' } },
    roles: [
      {
        name: 'api',
        commands: {
          development: { executable: 'bun', args: ['server.ts'] },
          production: { executable: 'bun', args: ['server.ts'] },
        },
        listener: {
          portVariable: 'API_PORT',
          bindVariable: 'BIND_HOST',
          readinessPath: '/health',
        },
        drainFloorMs: 0,
      },
    ],
    build: {
      command: { executable: 'bun', args: ['run', 'build'] },
      artifacts: ['dist'],
    },
    requires: [],
    release: {},
    env: { variables },
  });
}

/** A retired schema version 1 declaration payload used to assert fail-closed refusal. */
function retiredDeclarationV1(): string {
  return JSON.stringify({
    schemaVersion: 1,
    kind: 'application',
    identity: { slug: 'fixture', name: 'Fixture', description: { en: 'Fixture' } },
    roles: [
      {
        name: 'api',
        commands: {
          development: { executable: 'bun', args: ['server.ts'] },
          production: { executable: 'bun', args: ['server.ts'] },
        },
        listener: {
          portVariable: 'API_PORT',
          bindVariable: 'BIND_HOST',
          readinessPath: '/health',
        },
        drainFloorMs: 0,
      },
    ],
    build: {
      command: { executable: 'bun', args: ['run', 'build'] },
      artifacts: ['dist'],
    },
    requires: [],
    release: {},
    env: {
      variables: [
        { name: 'API_PORT', shape: 'integer', required: true },
        { name: 'BIND_HOST', shape: 'string', required: true },
        { name: 'PASSWORD', shape: 'string', required: true },
      ],
    },
  });
}

const VARIABLES: readonly ProjectEnvVariable[] = [
  { name: 'API_PORT', shape: 'integer', required: true, secret: false },
  { name: 'BIND_HOST', shape: 'string', required: true, secret: false },
  { name: 'PASSWORD', shape: 'string', required: true, secret: true },
  { name: 'WORKERS', shape: 'integer', required: true, secret: false },
  { name: 'DEBUG', shape: 'boolean', required: false, secret: false },
  { name: 'PUBLIC_URL', shape: 'url', required: true, secret: false },
  {
    name: 'MODE',
    shape: 'enum',
    required: true,
    members: ['live', 'quiet'],
    secret: false,
  },
  { name: 'NOTE', shape: 'string', required: false, secret: false },
  { name: 'DATABASE_URL', shape: 'url', required: true, secret: true },
];

const WITHOUT_DATABASE = {
  PASSWORD: 'ab#cd',
  WORKERS: '4',
  DEBUG: 'yes',
  PUBLIC_URL: 'https://example.invalid/app',
  MODE: 'quiet',
};
const SATISFIED = { ...WITHOUT_DATABASE, DATABASE_URL: 'postgres://user@db.invalid/app' };

const PROJECT = {
  processes: [],
  environmentNames: { required: [], ports: ['PORT'], database: ['DATABASE_URL'] },
};

describe('the project declaration is the one list of variables', () => {
  test('every value is judged by its declared shape and every refusal names the variable, never the value', () => {
    const declared = parseDeclaredEnvironment(
      projectDeclaration(VARIABLES),
      'project.json',
    );
    const supplied = deploymentSuppliedEnvironmentNames(PROJECT, {
      listenerVariables: declared.listenerVariables,
    });

    /* Positive control: a file holding every required value in its shape passes. */
    expect(
      declaredEnvironmentProblems({ declared, values: SATISFIED, supplied }),
    ).toEqual([]);

    const problems = declaredEnvironmentProblems({
      declared,
      values: {
        PASSWORD: '',
        WORKERS: `1.5${CANARY}`,
        DEBUG: `maybe${CANARY}`,
        PUBLIC_URL: `not a url ${CANARY}`,
        MODE: `loud${CANARY}`,
        NOTE: '',
      },
      supplied,
    });
    expect(problems).toEqual([
      'PASSWORD is required and empty; an empty value is unset',
      'WORKERS is not an integer',
      'DEBUG is not a boolean (true/false, 1/0, yes/no, on/off)',
      'PUBLIC_URL is not a URL',
      'MODE is not one of live, quiet',
      'DATABASE_URL is required and not set',
    ]);
    expect(problems.join('\n')).not.toContain(CANARY);
  });

  test('the names the deployment supplies are never asked of the private file, and the list of them is one', () => {
    const declared = parseDeclaredEnvironment(
      projectDeclaration(VARIABLES),
      'project.json',
    );
    const supplied = deploymentSuppliedEnvironmentNames(PROJECT, {
      listenerVariables: declared.listenerVariables,
      issuedDatabaseNames: ['DATABASE_URL'],
    });
    for (const name of [
      'API_PORT',
      'BIND_HOST',
      'PORT',
      'DATABASE_URL',
      ...ENGINE_RESERVED_ENVIRONMENT_NAMES,
    ])
      expect(supplied.has(name), name).toBeTrue();
    expect(ENGINE_RESERVED_ENVIRONMENT_NAMES).toContain('DEVKIT_RELEASE_SHA');
    expect(ENGINE_RESERVED_ENVIRONMENT_NAMES).toContain('DEVKIT_TRAFFIC_SWITCH_ADDRESS');
    expect(supplied.has('PASSWORD')).toBeFalse();
    expect(
      declaredEnvironmentProblems({
        declared,
        values: WITHOUT_DATABASE,
        supplied,
      }),
    ).toEqual([]);

    /* A database the node did not issue is the file's to name: required there like any other. */
    const notIssued = deploymentSuppliedEnvironmentNames(PROJECT, {
      listenerVariables: declared.listenerVariables,
    });
    expect(notIssued.has('DATABASE_URL')).toBeFalse();
    expect(
      declaredEnvironmentProblems({
        declared,
        values: WITHOUT_DATABASE,
        supplied: notIssued,
      }),
    ).toEqual(['DATABASE_URL is required and not set']);
  });

  test('a name the release declaration still requires has to be one of env.variables', () => {
    const declared = parseDeclaredEnvironment(
      projectDeclaration(VARIABLES),
      'project.json',
    );
    expect(undeclaredReleaseRequirements(declared, ['PASSWORD', 'WORKERS'])).toEqual([]);
    expect(undeclaredReleaseRequirements(declared, ['PASSWORD', 'LEGACY_TOKEN'])).toEqual(
      [
        'LEGACY_TOKEN is required by the release declaration and not declared in project.json env.variables',
      ],
    );
  });

  test('devkit env and setup read the declaration when there is one, and the release declaration when there is none', async () => {
    const fixture = await createReleaseFixture();
    const project = fixture.project;
    const declaration = {
      default: {
        id: 'fixture',
        env: { secret: ['OWN_SECRET'], plain: { OWN_PLAIN: '1' } },
      },
    };
    const root = await tempRoot('declared-env-names-');
    const withoutDeclaration = await declaredEnvNamesOf(declaration, project, root);
    expect(withoutDeclaration.declared).toBeNull();

    await writeFile(path.join(root, 'project.json'), projectDeclaration(VARIABLES));
    const withDeclaration = await declaredEnvNamesOf(declaration, project, root);
    expect(withDeclaration.declared?.source).toBe(path.join(root, 'project.json'));
    expect(withDeclaration.declaredSecrets).toEqual([
      'DATABASE_URL',
      'MODE',
      'PASSWORD',
      'PUBLIC_URL',
      'WORKERS',
    ]);
    expect(withDeclaration.declaredPlain).toContain('DEBUG');
    expect(withDeclaration.declaredPlain).toContain('NOTE');
    /* The listener's variables are the node's, never the file's. */
    for (const names of [
      withDeclaration.declaredSecrets,
      withDeclaration.declaredPlain,
    ]) {
      expect(names).not.toContain('API_PORT');
      expect(names).not.toContain('BIND_HOST');
    }

    await writeFile(path.join(root, 'project.json'), '{"schemaVersion": 99}');
    await expect(declaredEnvNamesOf(declaration, project, root)).rejects.toThrow(
      /project-declaration-invalid: .*project\.json/,
    );
  });
});

/** The fixture's node repository with one more commit holding `project.json`; its sha. */
async function commitDeclaration(
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>,
  text: string,
): Promise<string> {
  const work = await tempRoot('declared-env-work-');
  await git(work, 'clone', '--quiet', fixture.repositoryRoot, 'checkout');
  const checkout = path.join(work, 'checkout');
  await git(checkout, 'checkout', '--quiet', fixture.sha);
  await writeFile(path.join(checkout, 'project.json'), text);
  await git(checkout, 'add', 'project.json');
  await commit(checkout, 'declare the environment');
  const sha = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'push', '--quiet', 'origin', 'HEAD:refs/heads/declared');
  /* The release fetches its branch from upstream, so the commit becomes the branch's tip there. */
  await git(
    checkout,
    'push',
    '--quiet',
    path.join(fixture.root, 'upstream.git'),
    'HEAD:refs/heads/main',
  );
  return sha;
}

describe('the private file is admitted before a release switches', () => {
  test('a commit without a declaration is read as none, and one with a declaration is read at that commit', async () => {
    const fixture = await createReleaseFixture();
    expect(
      await readDeclaredEnvironmentAtSha({
        repositoryRoot: fixture.repositoryRoot,
        sha: fixture.sha,
      }),
    ).toBeNull();
    const sha = await commitDeclaration(fixture, projectDeclaration(VARIABLES));
    const declared = await readDeclaredEnvironmentAtSha({
      repositoryRoot: fixture.repositoryRoot,
      sha,
    });
    expect(declared?.source).toBe(`project.json at ${sha}`);
    expect(declared?.variables.map((variable) => variable.name)).toContain('PASSWORD');
  });

  test('a private file that leaves the declaration unmet is refused by name for a release that switches, and not for a rollback', async () => {
    const fixture = await createReleaseFixture();
    const sha = await commitDeclaration(fixture, projectDeclaration(VARIABLES));
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, sha });

    await expect(
      assertPrivateEnvironmentAdmitted(options, SATISFIED),
    ).resolves.toBeUndefined();

    const unmet = { ...SATISFIED, PASSWORD: '', WORKERS: `many${CANARY}` };
    const refusal = await assertPrivateEnvironmentAdmitted(options, unmet).then(
      () => null,
      (error: unknown) => String(error),
    );
    expect(refusal).toContain(
      `environment-declaration-unmet: ${fixture.environmentFile} against project.json at ${sha}`,
    );
    expect(refusal).toContain('PASSWORD is required and empty');
    expect(refusal).toContain('WORKERS is not an integer');
    expect(refusal).not.toContain(CANARY);

    await expect(
      assertPrivateEnvironmentAdmitted(
        ReleaseOptionsSchema.parse({
          ...options,
          command: 'rollback',
          expectedCurrent: fixture.sha,
        }),
        unmet,
      ),
    ).resolves.toBeUndefined();

    /* A commit without a declaration keeps working as before: nothing is asked of the file. */
    await expect(
      assertPrivateEnvironmentAdmitted(fixture.options, { FIXTURE: 'true' }),
    ).resolves.toBeUndefined();
  });

  test('a value the supervisor reads otherwise than the application is refused by name, and an agreeing reading passes', async () => {
    const fixture = await createReleaseFixture();
    const reads: string[] = [];
    const withReading = (reading: Record<string, string>) =>
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        processMode: 'supervisor',
        project: boundReleaseProject({
          ...fixture.project,
          processSupervisor: {
            ...fixture.project.processSupervisor,
            async readEnvironmentFile(file: string) {
              reads.push(file);
              return { ...reading, SYSTEMD_OWN: 'x' };
            },
          },
        }),
      });
    const application = { A: 'a\\b', B: 'value', C: `one\ntwo${CANARY}` };

    await expect(
      assertPrivateEnvironmentAdmitted(withReading(application), application),
    ).resolves.toBeUndefined();
    expect(reads).toEqual([fixture.environmentFile]);

    const refusal = await assertPrivateEnvironmentAdmitted(
      withReading({ A: 'ab', C: `one\\ntwo${CANARY}` }),
      application,
    ).then(
      () => null,
      (error: unknown) => String(error),
    );
    expect(refusal).toContain(
      `environment-file-read-differently: ${fixture.environmentFile}: A, B, C reach the process under fixture-supervisor otherwise than the application reads them`,
    );
    expect(refusal).not.toContain(CANARY);

    /* A run that starts no process through the supervisor does not ask it. */
    reads.length = 0;
    await expect(
      assertPrivateEnvironmentAdmitted(
        ReleaseOptionsSchema.parse({
          ...withReading({}),
          processMode: 'filesystem',
        }),
        application,
      ),
    ).resolves.toBeUndefined();
    expect(reads).toEqual([]);
  });

  test('a release of a commit whose declaration the private file leaves unmet stops before it switches', async () => {
    const fixture = await createReleaseFixture();
    const sha = await commitDeclaration(fixture, projectDeclaration(VARIABLES));
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, sha });
    const layout = createReleaseLayout(options);
    const fileOf = (values: Record<string, string>) =>
      Object.entries(values)
        .map(([name, value]) => `${name}='${value}'\n`)
        .join('');
    const satisfied = fileOf(SATISFIED);

    await writeFile(fixture.environmentFile, fileOf({ ...SATISFIED, PASSWORD: '' }));
    await expect(runRelease(options)).rejects.toThrow(
      `environment-declaration-unmet: ${fixture.environmentFile} against project.json at ${sha}: PASSWORD is required and empty; an empty value is unset`,
    );
    expect(await pathExists(layout.currentLink)).toBeFalse();

    /* Control: the same release with every declared value in its shape switches. */
    await writeFile(fixture.environmentFile, satisfied);
    await runRelease(options);
    expect(await pathExists(layout.currentLink)).toBeTrue();
  }, 120_000);

  test('the comparison names a variable missing from the supervisor reading or valued otherwise, sorted', () => {
    expect(
      environmentReadDifferently({ B: '1', A: '2' }, { A: '2', B: '1', Z: '9' }),
    ).toEqual([]);
    expect(
      environmentReadDifferently({ B: '1', A: '2', C: '3' }, { A: '3', C: '3' }),
    ).toEqual(['A', 'B']);
  });

  test('declaration v2 validates finite number values without leaking them and refuses retired schemaVersion 1', () => {
    expect(() =>
      parseDeclaredEnvironment(retiredDeclarationV1(), 'project.json'),
    ).toThrow(/project-declaration-invalid: project\.json.*1/);

    const v2 = parseDeclaredEnvironment(
      projectDeclaration([
        { name: 'API_PORT', shape: 'integer', required: true, secret: false },
        { name: 'BIND_HOST', shape: 'string', required: true, secret: false },
        { name: 'RATIO', shape: 'number', required: true, secret: false },
        { name: 'SESSION_SIGNING', shape: 'string', required: true, secret: true },
      ]),
      'project.json',
    );
    expect(v2.schemaVersion).toBe(2);
    expect(v2.secrecy).toEqual(
      new Map([
        ['API_PORT', false],
        ['BIND_HOST', false],
        ['RATIO', false],
        ['SESSION_SIGNING', true],
      ]),
    );
    const supplied = new Set(['API_PORT', 'BIND_HOST']);
    for (const valid of ['0.25', '1.5', '1e3', '-0.5', '0']) {
      expect(
        declaredEnvironmentProblems({
          declared: v2,
          values: { RATIO: valid, SESSION_SIGNING: 'signing-value-1234' },
          supplied,
        }),
      ).toEqual([]);
    }
    for (const invalid of [`abc${CANARY}`, 'Infinity', '-Infinity', 'NaN']) {
      const problems = declaredEnvironmentProblems({
        declared: v2,
        values: { RATIO: invalid, SESSION_SIGNING: 'signing-value-1234' },
        supplied,
      });
      expect(problems).toEqual(['RATIO is not a finite number']);
      expect(problems.join('\n')).not.toContain(CANARY);
    }
  });

  test('runRelease redacts secret: true from declaration v2, keeps secret: false unmasked by name, and keeps heuristics without project.json', async () => {
    const signingValue = 'opaque-signing-canary-9811';
    const publicKeyValue = 'widget-public-canary-4422';
    const customKeyValue = 'custom-label-canary-7733';
    const envText = [
      `SESSION_SIGNING=${signingValue}`,
      `NEXT_PUBLIC_WIDGET_KEY=${publicKeyValue}`,
      `CUSTOM_LABEL_KEY=${customKeyValue}`,
      'SAMPLE_RATE=0.25',
      '',
    ].join('\n');
    const gateCommand = {
      executable: 'printf',
      args: ['s=%s p=%s c=%s\n', signingValue, publicKeyValue, customKeyValue],
    };

    const runWith = async (declarationText: string | null): Promise<string> => {
      const fixture = await createReleaseFixture();
      const sha =
        declarationText === null
          ? fixture.sha
          : await commitDeclaration(fixture, declarationText);
      await writeFile(fixture.environmentFile, envText, { mode: 0o600 });
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        sha,
        project: {
          ...fixture.options.project,
          environmentNames: {
            required: [],
            ports: fixture.options.project.environmentNames?.ports ?? [],
            database: [],
          },
          commands: { ...fixture.options.project.commands, gates: gateCommand },
          componentCommands: {
            ...fixture.options.project.componentCommands,
            gates: {
              'fixture-gate': { ...gateCommand, phase: 'validate', dependsOn: [] },
            },
          },
        },
      });
      const layout = createReleaseLayout(options);
      await runRelease(options);
      const files = (await readdir(layout.attemptsRoot)).filter((name) =>
        name.endsWith('.log.jsonl'),
      );
      expect(files.length).toBeGreaterThan(0);
      const chunks = await Promise.all(
        files.map((name) => readFile(path.join(layout.attemptsRoot, name), 'utf8')),
      );
      return chunks.join('\n');
    };

    const v2Log = await runWith(
      projectDeclaration([
        { name: 'API_PORT', shape: 'integer', required: true, secret: false },
        { name: 'BIND_HOST', shape: 'string', required: true, secret: false },
        { name: 'SESSION_SIGNING', shape: 'string', required: true, secret: true },
        {
          name: 'NEXT_PUBLIC_WIDGET_KEY',
          shape: 'string',
          required: true,
          secret: false,
        },
        { name: 'CUSTOM_LABEL_KEY', shape: 'string', required: true, secret: false },
        { name: 'SAMPLE_RATE', shape: 'number', required: true, secret: false },
      ]),
    );
    expect(v2Log).not.toContain(signingValue);
    expect(v2Log).toContain('s=[redacted]');
    expect(v2Log).toContain(`p=${publicKeyValue}`);
    expect(v2Log).toContain(`c=${customKeyValue}`);

    const undeclaredLog = await runWith(null);
    expect(undeclaredLog).toContain(`s=${signingValue}`);
    expect(undeclaredLog).toContain(`p=${publicKeyValue}`);
    expect(undeclaredLog).not.toContain(customKeyValue);
  }, 120_000);
});
