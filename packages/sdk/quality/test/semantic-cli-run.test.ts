import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { parseArguments } from '../src/cli-arguments.ts';
import { auditExitCode } from '../src/cli-backlog-report.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { PARTICIPANT_ROLES } from '../src/participant-identity.ts';
import type { ParticipantIdentityIssue } from '../src/participant-identity-audit.ts';
import { templateNames } from '../src/policy-plugins.ts';
import { RepositoryPolicySchema } from '../src/repository-content-contract.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';
import { statedTask } from './fixtures/stated-task.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

/**
 * One invocation of the command line, in this process, with its two streams captured and its
 * directory a temporary one. Nothing exits the process: the code is what the command returned.
 */
async function cli(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    environment,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function project(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-quality-cli-');
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, statedTask(target, contents));
  }
  return root;
}

const task = (status: string, ...fields: string[]) =>
  [
    '---',
    'title: A task',
    `status: ${status}`,
    'updated: 2026-10-01',
    ...fields,
    '---',
    '',
  ].join('\n');

describe('the argument registry', () => {
  test('a flag takes the next argument, a switch takes none, and everything else is a path', () => {
    expect(
      parseArguments(['src', '--report', 'r.json', '--write', 'lib', '--keys', '']),
    ).toEqual({
      status: 'parsed',
      options: new Map([
        ['--report', 'r.json'],
        ['--write', ''],
        ['--keys', ''],
      ]),
      paths: ['src', 'lib'],
    });
  });

  test('a flag with nothing after it is refused by name rather than read as a path', () => {
    expect(parseArguments(['--report'])).toEqual({
      status: 'refused',
      message: '--report requires a value',
    });
  });

  test('a flag followed by a switch is refused rather than consuming the switch as its value', () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['--participant', '--help'],
      ['--participant-policy', '--help'],
      ['--project', '--write'],
      ['--raw-artifact-registry', '--help'],
      ['--report', '--json'],
    ];
    for (const [flag, switchFlag] of pairs) {
      expect(parseArguments([flag, switchFlag])).toEqual({
        status: 'refused',
        message: `${flag} requires a value`,
      });
    }
    expect(
      parseArguments(['--raw-artifact-registry', 'data/artifacts.json', 'docs']),
    ).toEqual({
      status: 'parsed',
      options: new Map([['--raw-artifact-registry', 'data/artifacts.json']]),
      paths: ['docs'],
    });
  });
});

describe('the command line as a whole', () => {
  test('no operation, or one that does not exist, prints the usage line and exits 2', async () => {
    const root = await project({});
    for (const argv of [[], ['frobnicate']]) {
      const result = await cli(argv, root);
      expect(result.code).toBe(2);
      expect(result.err).toContain(
        'Usage: devkit quality <scan|check|connect|imports|policy|policy-profile|plugins|unused-deps|workspace-versions|rule-links|about|backlog|doc-blocks|doc-views|evidence|epochs|declared-requirements|reply-to|stamp|plan-numbers|requirements-index|requirements-trace|stage-scope|gate-status|client-source-names|owner-leaks|prose-scripts|test>',
      );
    }
  });

  test('a flag with no value exits 2 naming the flag', async () => {
    const result = await cli(['backlog', '--report'], await project({}));
    expect(result).toEqual({ code: 2, out: '', err: '--report requires a value' });
  });

  test('scan refuses to run on no path, and the retired update is an unknown operation', async () => {
    const root = await project({});
    expect(await cli(['scan'], root)).toMatchObject({
      code: 2,
      err: 'Usage: devkit quality scan <file-or-directory> [...]',
    });
    expect((await cli(['update', 'src'], root)).code).toBe(2);
  });
});

describe('scan and check', () => {
  test('a silent catch blocks, a clean file passes, and scan accepts no report', async () => {
    const root = await project({
      'src/clean.ts': 'export const a = 1;\n',
      'bad/silent.ts': 'export function f() {\n  try {\n    g();\n  } catch {}\n}\n',
    });
    expect(await cli(['scan', 'src'], root)).toMatchObject({
      code: 0,
      out: '✅ semantic quality: no blocking findings (1 files)',
    });
    const blocked = await cli(['scan', 'bad'], root);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain('1 blocking finding(s)');
    expect(blocked.err).toContain('bad/silent.ts:');
    expect(await cli(['scan', 'src', '--report', 'r.json'], root)).toMatchObject({
      code: 2,
      err: 'scan does not accept --report',
    });
  });

  test('a warning is printed for review and does not block', async () => {
    const root = await project({
      'src/warn.ts':
        "export function f(counts: Record<'a' | 'b', number> = {}) { return counts; }\n",
    });
    const result = await cli(['scan', 'src'], root);
    expect(result.code).toBe(0);
    expect(result.err).toContain('findings for review');
  });

  test('a default whose type is not readable is said as not checked, not as a finding', async () => {
    const root = await project({
      'src/schema.ts':
        "import type { z } from 'zod';\nexport function f(input: z.output<typeof Input> = {}) { return input; }\n",
    });
    const result = await cli(['scan', 'src'], root);
    expect(result.code).toBe(0);
    expect(result.err).toContain(
      '1 line(s) not checked, their type is not readable here (domain-empty-default 1)',
    );
    expect(result.err).not.toContain('findings for review');
  });

  test('check takes no paths: what it scans is declared in the passport', async () => {
    const root = await project({ 'src/a.ts': 'export const a = 1;\n' });
    expect(await cli(['check', 'src'], root)).toMatchObject({
      code: 2,
      err: 'Usage: devkit quality check [--fresh] [--private-names <file>] (what to scan is declared as rules.scan.roots in .passport.json)',
    });
  });
});

describe('imports and unused-deps', () => {
  test('imports propagates an unreadable scan path instead of accepting an empty corpus', async () => {
    const root = await project({ 'src/file.ts': 'export const value = 1;' });
    await expect(cli(['imports', 'src/file.ts/child.ts'], root)).rejects.toThrow(
      'ENOTDIR',
    );
  });
  test('imports refuses actual parser failure instead of printing success', async () => {
    const root = await project({
      'package.json': '{"name":"fixture"}',
      'src/broken.ts': 'import { broken',
    });
    const out: string[] = [];
    try {
      await runSemanticCli(['imports', 'src'], {
        cwd: root,
        packageRoot: PACKAGE_ROOT,
        out: (line) => out.push(line),
        err: () => {},
      });
      throw new Error('Broken module was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw error;
      expect(error.message).toContain('src/broken.ts');
      expect(error.cause).toBeInstanceOf(AggregateError);
    }
    expect(out).toEqual([]);
  });
  test('an import no manifest declares is reported with its file, line and package', async () => {
    const root = await project({
      'package.json': JSON.stringify({ name: 'app', dependencies: { zod: '1.0.0' } }),
      'src/ok.ts': "import { z } from 'zod';\nexport const s = z;\n",
      'src/bad.ts': "import left from 'left-pad';\nexport default left;\n",
    });
    const result = await cli(['imports', 'src'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "src/bad.ts:1  left-pad is not declared in package.json (import 'left-pad')",
    );
    expect(result.err).toContain('1 undeclared import(s)');
    expect(await cli(['imports', 'src/ok.ts'], root)).toMatchObject({
      code: 0,
      out: '✅ import boundary: every bare import is declared',
    });
  });

  test('imports needs a directory and takes no report', async () => {
    const root = await project({});
    expect((await cli(['imports'], root)).code).toBe(2);
    expect((await cli(['imports', 'src', '--report', 'r'], root)).code).toBe(2);
  });

  test('a declared dependency nothing references fails the command', async () => {
    const workspaceWith = (source: string) =>
      project({
        'package.json': JSON.stringify({ name: 'workspace' }),
        'packages/app/package.json': JSON.stringify({
          name: 'app',
          dependencies: { zod: '1.0.0' },
        }),
        'packages/app/src/a.ts': source,
      });
    const unused = await cli(
      ['unused-deps'],
      await workspaceWith('export const a = 1;\n'),
    );
    expect(unused.code).toBe(1);
    expect(unused.err).toContain('unused dependencies: 1 declared and unreferenced');
    const used = await cli(
      ['unused-deps'],
      await workspaceWith("import { z } from 'zod';\nexport const s = z;\n"),
    );
    expect(used.code).toBe(0);
    expect(used.out).toContain('every declaration is referenced');
  });
});

describe('stamp and reply-to', () => {
  const document = (extra = '') =>
    [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-01-01 10:00 +07:00',
      'updated: 2026-01-01 10:00 +07:00',
      extra,
      '---',
      '',
      'body',
      '',
    ]
      .filter((line, index, all) => !(line === '' && all[index - 1] === '---' && false))
      .join('\n');

  test('stamp sets the clock-read time on the field it names and says what it wrote', async () => {
    const root = await project({ 'task.md': document() });
    const result = await cli(['stamp', 'task.md'], root);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(
      /^task\.md: updated = \d{4}-\d\d-\d\d \d\d:\d\d \+07:00 · Asia\/Novosibirsk from owner file \/.+\/devkit\/owner\.json$/,
    );
    const stamped = await readFile(path.join(root, 'task.md'), 'utf8');
    expect(stamped).not.toContain('updated: 2026-01-01 10:00 +07:00');
    expect(stamped).toContain('created: 2026-01-01 10:00 +07:00');
  });

  test('one refused document is reported and the rest are still stamped', async () => {
    const root = await project({ 'task.md': document(), 'bare.md': 'no frontmatter\n' });
    const result = await cli(['stamp', 'bare.md', 'task.md'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('bare.md:');
    expect(result.out).toContain('task.md: updated =');
  });

  test('stamp states its usage when it has nothing to stamp or is given a report', async () => {
    const root = await project({});
    expect((await cli(['stamp'], root)).code).toBe(2);
    expect((await cli(['stamp', 'a.md', '--report', 'r'], root)).code).toBe(2);
    const emptyReport = await cli(['stamp', 'a.md', '--report', ''], root);
    expect(emptyReport.code).toBe(2);
    expect(emptyReport.err).toContain('Usage: devkit quality stamp');
    const participant = await cli(
      ['stamp', '--participant', 'role=implemented', 'a.md', 'b.md'],
      root,
    );
    expect(participant.code).toBe(2);
    expect(participant.err).toContain('stamp --participant role=implemented');
    expect(participant.err).toContain('--participant-policy');
  });

  test('stamp --help prints both modes to stdout, exits 0, and leaves files untouched', async () => {
    const initial = document();
    const root = await project({ 'task.md': initial });
    const help = await cli(['stamp', '--help'], root);
    expect(help.code).toBe(0);
    expect(help.err).toBe('');
    for (const token of [
      'Usage: devkit quality stamp [--completed] [--created] <document...>',
      '--participant <fields>',
      '--participant-policy <policy>',
      '--project <project-key>',
      '--created',
      '--completed',
      'key=value',
      'JSON object with string values',
      'participant-field-unknown',
      'participant-policy-conflict',
      'strictly one document',
      '`--created` and `--completed` date it too',
      'ignored without --participant',
      ...PARTICIPANT_ROLES,
      ...RepositoryPolicySchema.options,
    ]) {
      expect(help.out).toContain(token);
    }
    const helpBeforeReport = await cli(['stamp', '--report', 'r', '--help'], root);
    expect(helpBeforeReport.code).toBe(0);
    expect(helpBeforeReport.err).toBe('');
    expect(helpBeforeReport.out).toContain('--participant-policy');
    const withParticipant = await cli(
      ['stamp', '--participant', 'role=implemented', '--help', 'task.md'],
      root,
    );
    expect(withParticipant.code).toBe(0);
    expect(withParticipant.err).toBe('');
    expect(withParticipant.out).toContain('--participant-policy');
    expect(await readFile(path.join(root, 'task.md'), 'utf8')).toBe(initial);
  });

  test('stamp refuses a switch directly after a value flag with exit 2 and leaves the file untouched', async () => {
    const initial = document();
    const root = await project({ 'task.md': initial });
    for (const flag of ['--participant', '--participant-policy', '--project']) {
      const result = await cli(['stamp', flag, '--help', 'task.md'], root);
      expect(result).toEqual({ code: 2, out: '', err: `${flag} requires a value` });
    }
    expect(await readFile(path.join(root, 'task.md'), 'utf8')).toBe(initial);
  });

  test('a participant row with a missing field is refused with the document named', async () => {
    const root = await project({ 'task.md': document() });
    const result = await cli(
      ['stamp', '--participant', 'role=implemented', 'task.md'],
      root,
    );
    expect(result.code).toBe(1);
    expect(result.err.startsWith('task.md: ')).toBeTrue();
  });

  const HANDED_OVER = `---
title: Answerable
status: inbox
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5
    address: peer:one
    at: 2026-09-15 08:33 +07:00
  - role: handed-over
    harness: "Claude Code"
    model: "Opus 5"
    address: "peer:one"
    at: 2026-09-15 08:34 +07:00
---

x
`;

  test('reply-to prints the address and role the handover names', async () => {
    const root = await project({ 'task.md': HANDED_OVER });
    expect(await cli(['reply-to', 'task.md'], root)).toEqual({
      code: 0,
      out: 'peer:one\thanded-over',
      err: '',
    });
  });

  test('reply-to refuses a handover that names a title, and says what it did not choose', async () => {
    const root = await project({
      'task.md': HANDED_OVER.replace(
        '    address: "peer:one"\n    at: 2026-09-15 08:34',
        '    title: "peer:one"\n    at: 2026-09-15 08:34',
      ),
    });
    const result = await cli(['reply-to', 'task.md'], root);
    expect(result.code).toBe(2);
    expect(result.err).toContain('reply refused:');
    expect(result.err).toContain('it is printed and not used');
  });

  test('reply-to needs one task file with a frontmatter', async () => {
    const root = await project({ 'bare.md': 'no frontmatter\n' });
    expect((await cli(['reply-to'], root)).code).toBe(2);
    expect((await cli(['reply-to', 'a', 'b'], root)).code).toBe(2);
    expect(await cli(['reply-to', 'bare.md'], root)).toMatchObject({
      code: 2,
      err: 'bare.md: the task has no frontmatter, so it names nobody to answer',
    });
  });
});

describe('declared-requirements and epochs', () => {
  test('declared-requirements distinguishes an absent declaration from the suite defaults', async () => {
    const root = await project({});
    expect(await cli(['declared-requirements'], root)).toMatchObject({
      code: 0,
      out: '⚠️ backlog declaration: this repository declares no contract; suite task-classification defaults still apply',
    });
  });

  test('epochs reads the journals, answers --help without reading, and refuses a bad --now', async () => {
    const root = await project({});
    expect((await cli(['epochs'], root)).out).toContain(
      'epochs: 0 journal(s), 0 active, no findings',
    );
    expect((await cli(['epochs', '--help'], root)).out).toContain(
      'Usage: devkit quality epochs',
    );
    /* The alarm's question about a journal directory that is not there is unreadable, never "not due". */
    const unreadable = await cli(
      ['epochs', '--due', '--now', '2026-10-06T00:00:00Z'],
      root,
    );
    expect(unreadable.code).toBe(2);
    expect(unreadable.err).toContain('cannot be read');
    const journals = await project({});
    await mkdir(path.join(journals, 'docs/epochs'), { recursive: true });
    /* A directory with no active journal is a format error the alarm must say loudly, as JSON, not a quiet "not due". */
    const empty = await cli(
      ['epochs', '--due', '--now', '2026-10-06T00:00:00Z'],
      journals,
    );
    expect(empty.code).toBe(2);
    expect(JSON.parse(empty.out)).toMatchObject({ schema: 'epoch-due/v1', ok: false });
    expect(await cli(['epochs', '--due', '--now', 'not a time'], root)).toMatchObject({
      code: 2,
      err: '--now takes an ISO instant',
    });
  });
});

describe('the policy commands', () => {
  /* Every rule the package ships: the list is the package's own, not a copy that goes stale. */
  const shipped = templateNames(PACKAGE_ROOT);
  const passport = (rules: unknown) =>
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules,
    });

  test('without a declaration every policy command says so and exits 1', async () => {
    const root = await project({});
    for (const operation of ['policy', 'plugins', 'policy-profile']) {
      const result = await cli([operation], root);
      expect(result.code).toBe(1);
      expect(result.err).toContain('declares no repository policy');
    }
  });

  test('a declaration that defers a rule the suite does not ship is refused and writes nothing', async () => {
    const root = await project({
      '.passport.json': passport({
        biomeProfile: 'strict',
        deferred: { 'no-such-rule.grit': 'typo' },
      }),
    });
    const result = await cli(['plugins', 'rules'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('no-such-rule.grit is not a rule this suite ships');
    expect(result.err).toContain('defers a rule this suite does not ship');
    expect(await readdir(root)).not.toContain('rules');
    expect((await cli(['policy'], root)).err).toContain(
      'defers a rule this suite does not ship',
    );
  });

  test('plugins writes only the parametrised rules and the restricted-imports file, and policy then finds the policy active', async () => {
    const root = await project({
      '.passport.json': passport({
        biomeProfile: 'strict',
        boundaries: {
          uiPrimitives: ['packages/ui'],
          mcpAdapter: ['src/adapters/mcp'],
          apiPathPrefix: '/api',
        },
      }),
      '.devkit/plugins/old-rule.grit': '// a rule no longer adopted\n',
    });
    const written = await cli(['plugins'], root);
    expect(written.code).toBe(0);
    expect(written.out).toContain('policy materialised into');
    const files = await readdir(path.join(root, '.devkit/plugins'));
    expect(files).not.toContain('old-rule.grit');
    /* A rule that does not depend on the project is read from the package and leaves no copy. */
    expect(files.filter((name) => name.endsWith('.grit')).sort()).toEqual([
      'no-native-inline-style.grit',
      'no-raw-ui-primitives.grit',
      'stitchkit-consumer-contract.grit',
    ]);

    await writeFile(
      path.join(root, 'biome.json'),
      JSON.stringify({
        extends: [
          'stitchdevkit/quality/biome',
          `./.devkit/plugins/${files.find((name) => !name.endsWith('.grit'))}`,
        ],
        plugins: [
          ...files
            .filter((name) => name.endsWith('.grit'))
            .map((name) => `./.devkit/plugins/${name}`),
          ...shipped
            .filter((name) => !files.includes(name))
            .map((name) => `./node_modules/stitchdevkit/quality/plugins/${name}`),
        ],
      }),
    );
    const active = await cli(['policy'], root);
    expect(active.err).toBe('');
    expect(active.out).toContain('policy active in biome.json');
    expect(active.code).toBe(0);

    await writeFile(
      path.join(root, 'biome.json'),
      JSON.stringify({ extends: [], plugins: [] }),
    );
    const inactive = await cli(['policy'], root);
    expect(inactive.code).toBe(1);
    expect(inactive.err).toContain('policy is not active in biome.json');
  });

  test('plugins and policy refuse a report and extra paths', async () => {
    const root = await project({});
    expect((await cli(['plugins', 'a', 'b'], root)).code).toBe(2);
    expect((await cli(['plugins', '--report', 'r'], root)).code).toBe(2);
    expect((await cli(['policy', 'a', 'b'], root)).code).toBe(2);
    expect((await cli(['policy-profile', '--report', 'r'], root)).code).toBe(2);
  });
});

describe('the backlog command', () => {
  const repair = task('inbox', 'related: docs/backlog/inbox/2026-09-01-b.md');

  test('--help is answered before anything is read', async () => {
    const result = await cli(['backlog', '--help'], await project({}));
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: devkit quality backlog [root] [options]');
    expect(result.out).toContain('--audit-participants');
  });

  test('the identity audit is read-only, and --require wants a field and a date', async () => {
    const root = await project({});
    expect(await cli(['backlog', '--audit-participants', '--write'], root)).toMatchObject(
      {
        code: 2,
        err: '--audit-participants is read-only and cannot be combined with --write',
      },
    );
    expect(await cli(['backlog', '--require', 'participants'], root)).toMatchObject({
      code: 2,
      err: '--require takes <field>:<YYYY-MM-DD>',
    });
  });

  test('a clean backlog passes and --report leaves the numbers a gate reads', async () => {
    const root = await project({ 'docs/backlog/inbox/2026-09-01-a.md': task('inbox') });
    const result = await cli(['backlog', '--report', 'report.json'], root);
    expect(result.code).toBe(0);
    const report = JSON.parse(await readFile(path.join(root, 'report.json'), 'utf8'));
    expect(report).toMatchObject({
      schema: 'backlog-contract-report/v1',
      tasks: 1,
      findings: [],
    });
  });

  test('a finding fails the check, and the shape change a repair brings is named before it is written', async () => {
    const root = await project({
      'docs/backlog/inbox/2026-09-01-a.md': task(
        'inbox',
        'related: docs/backlog/done/2026-09-01-b.md',
      ),
      'docs/backlog/done/2026-09-01-b.md': task('done'),
    });
    const result = await cli(['backlog'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('1 reference(s) become a bare file name');
  });

  test('--write repairs until nothing more changes and then reports the result', async () => {
    const root = await project({
      'docs/backlog/inbox/2026-09-01-a.md': task(
        'inbox',
        'related: docs/backlog/done/2026-09-01-b.md',
      ),
      'docs/backlog/done/2026-09-01-b.md': task('done'),
    });
    const result = await cli(['backlog', '--write'], root);
    expect(result.out).toContain('repaired');
    expect(result.out).toContain('1 reference(s) become a bare file name');
    expect(result.code).toBe(0);
    expect(
      await readFile(path.join(root, 'docs/backlog/inbox/2026-09-01-a.md'), 'utf8'),
    ).toContain('related: 2026-09-01-b.md');
  });

  test('a repair inside a stage the write does not cover is withheld and named, and a named stage is written', async () => {
    const root = await project({
      'docs/backlog/done/2026-09-01-a.md': task(
        'done',
        'related: docs/backlog/inbox/2026-09-01-b.md',
      ),
      'docs/backlog/inbox/2026-09-01-b.md': task('inbox'),
    });
    const withheld = await cli(['backlog', '--write'], root);
    expect(withheld.out).toContain('1 repair(s) withheld');
    expect(withheld.out).toContain('--write-stages');
    expect(
      await readFile(path.join(root, 'docs/backlog/done/2026-09-01-a.md'), 'utf8'),
    ).toContain('related: docs/backlog/inbox/2026-09-01-b.md');
    const covered = await cli(
      ['backlog', '--write', '--write-stages', 'done,inbox'],
      root,
    );
    expect(covered.out).toContain('repaired docs/backlog/done/2026-09-01-a.md');
    expect(
      await readFile(path.join(root, 'docs/backlog/done/2026-09-01-a.md'), 'utf8'),
    ).toContain('related: 2026-09-01-b.md');
  });

  test('--keys with an empty value registers nothing, which is an answer and not an absence', async () => {
    const root = await project({
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'updated: 2026-10-01',
        'requested-by: owner/absent',
        '---',
        '',
      ].join('\n'),
    });
    expect((await cli(['backlog'], root)).code).toBe(0);
    const registered = await cli(['backlog', '--keys', ''], root);
    expect(registered.code).toBe(1);
    expect(registered.out).toContain('unknown-repository-key');
  });

  test('backlog reads --raw-artifact-registry as an option rather than a positional path', async () => {
    const raw = 'Quoted: docs/backlog/inbox/2026-09-01-a.md\n';
    const digest = createHash('sha256').update(raw).digest('hex');
    const root = await project({
      'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
      'docs/sources/record.md': raw,
      'data/artifacts.json': JSON.stringify({
        schemaVersion: 1,
        files: [{ path: 'docs/sources/record.md', sha256: digest }],
      }),
    });
    expect((await cli(['backlog'], root)).code).toBe(1);
    const sealed = await cli(
      ['backlog', '--raw-artifact-registry', 'data/artifacts.json'],
      root,
    );
    expect(sealed.code).toBe(0);
    expect(sealed.out).toContain('✅ backlog contract');
    const missing = await cli(['backlog', '--raw-artifact-registry', '--help'], root);
    expect(missing).toEqual({
      code: 2,
      out: '',
      err: '--raw-artifact-registry requires a value',
    });
  });

  test('the audit prints its own JSON and exits by what it found', async () => {
    const root = await project({ 'docs/backlog/inbox/2026-09-01-a.md': repair });
    const result = await cli(
      ['backlog', '--audit-participants', '--report', 'audit.json'],
      root,
    );
    expect(JSON.parse(result.out)).toMatchObject({
      schema: 'participant-identity-audit/v1',
    });
    expect(JSON.parse(await readFile(path.join(root, 'audit.json'), 'utf8')).schema).toBe(
      'participant-identity-audit/v1',
    );
  });

  describe('the audit exit code', () => {
    const issue = (
      field: string,
      disposition: ParticipantIdentityIssue['disposition'],
    ) => ({
      file: 'task.md',
      entry: 1,
      field,
      message: 'the row is incomplete',
      disposition,
    });
    const identity = (issues: ParticipantIdentityIssue[], unknown = 0) => ({
      issues,
      unknown,
    });

    test('an enforced issue is 1, an unjudged identity or an unconfigured log is 2, a clean audit is 0', () => {
      expect(auditExitCode(identity([issue('harness', 'enforced')]))).toBe(1);
      expect(auditExitCode(identity([], 3))).toBe(2);
      expect(auditExitCode(identity([issue('participants', 'unconfigured')]))).toBe(2);
      expect(auditExitCode(identity([issue('harness', 'unconfigured')]))).toBe(0);
      expect(auditExitCode(identity([]))).toBe(0);
      /* An enforced issue outranks an unjudged one. */
      expect(
        auditExitCode(
          identity([issue('participants', 'unconfigured'), issue('harness', 'enforced')]),
        ),
      ).toBe(1);
    });
  });
});
