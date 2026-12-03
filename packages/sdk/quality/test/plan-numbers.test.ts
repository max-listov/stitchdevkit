import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import {
  computeWaves,
  countOf,
  inspectCount,
  inspectPlanGraph,
  inspectPlanLifecycle,
  inspectPlanNumbers,
  inspectWaveTable,
  openChain,
  PlanNumbersDeclarationSchema,
  parseWaveTable,
} from '../src/plan-numbers.ts';
import { type PlanTask, planTaskOf } from '../src/plan-tasks.ts';

const tempRoot = temporaryRoots();

function task(
  file: string,
  dependsOn: string[] = [],
  stage: PlanTask['stage'] = 'planned',
): PlanTask {
  return {
    file,
    stage,
    fields: {},
    dependsOn,
    parents: [],
  };
}

const graph = [
  task('2026-11-01-closed.md', [], 'done'),
  task('2026-11-01-a.md', ['2026-11-01-closed.md']),
  task('2026-11-01-b.md', ['2026-11-01-a.md']),
  task('2026-11-01-c.md', ['2026-11-01-a.md', '2026-11-01-b.md']),
];
const TABLE =
  '| Stage | Tasks |\n|---|---|\n| 0 | `a` |\n| 1 | `b` |\n| 2 | `c` |\n\n| 3 | `after-the-table` |\n';

describe('wave tables', () => {
  const waves = computeWaves(graph);
  const inspect = (markdown: string) =>
    inspectWaveTable('doc', parseWaveTable(markdown, 'Stage'), waves).join('\n');

  test('a wave is the longest open path and closed tasks do not count', () => {
    expect([...waves]).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    expect(parseWaveTable(TABLE, 'Stage').has('after-the-table')).toBe(false);
    expect(inspect(TABLE)).toBe('');
  });

  test('a moved, missing or extra task is named', () => {
    expect(inspect(TABLE.replace('| 2 | `c` |', '| 1 | `c` |'))).toContain(
      'c stands in wave 1, computed 2',
    );
    expect(inspect(TABLE.replace('| 2 | `c` |', '| 2 | — |'))).toContain('c is missing');
    expect(inspect(TABLE.replace('| 2 | `c` |', '| 2 | `c`<br>`z` |'))).toContain(
      'names z',
    );
    expect(inspect('no table here')).toContain('no wave table found');
  });

  test('a task with an owner or declared outside stands in no wave', () => {
    const handed = { ...task('2026-11-01-out.md'), fields: { owner: 'somebody' } };
    expect(computeWaves([...graph, handed]).has('out')).toBe(false);
    expect(computeWaves(graph, ['2026-11-01-c.md']).has('c')).toBe(false);
  });

  test('a task listed in two waves is rejected in both row orders, naming every listed wave', () => {
    const fourThenZero =
      '| Stage | Tasks |\n|---|---|\n| 4 | `a` |\n| 0 | `a` |\n| 1 | `b` |\n| 2 | `c` |\n';
    const zeroThenFour =
      '| Stage | Tasks |\n|---|---|\n| 0 | `a` |\n| 1 | `b` |\n| 2 | `c` |\n| 4 | `a` |\n';
    expect(parseWaveTable(fourThenZero, 'Stage').get('a')).toEqual([4, 0]);
    expect(parseWaveTable(zeroThenFour, 'Stage').get('a')).toEqual([0, 4]);

    const firstFindings = inspect(fourThenZero);
    expect(firstFindings).toContain('a is listed 2 times in the wave table (waves 4, 0)');
    expect(firstFindings).toContain('a stands in wave 4, computed 0');

    const secondFindings = inspect(zeroThenFour);
    expect(secondFindings).toContain(
      'a is listed 2 times in the wave table (waves 0, 4)',
    );
    expect(secondFindings).toContain('a stands in wave 4, computed 0');

    const duplicatedSameWave =
      '| Stage | Tasks |\n|---|---|\n| 0 | `a`<br>`a` |\n| 1 | `b` |\n| 2 | `c` |\n';
    expect(inspect(duplicatedSameWave)).toContain(
      'a is listed 2 times in the wave table (waves 0, 0), computed 0',
    );
  });

  test('inspectWaveTable stays compatible with single-number wave maps', () => {
    const singleMap = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    expect(inspectWaveTable('doc', singleMap, waves)).toEqual([]);
    expect(
      inspectWaveTable('doc', new Map([...singleMap, ['c', 1]]), waves).join('\n'),
    ).toContain('c stands in wave 1, computed 2');
  });

  test('open tasks sharing a short name across dates are disambiguated without silent overwrite', () => {
    const first = task('2026-10-01-foo.md');
    const second = task('2026-11-01-foo.md', ['2026-10-01-foo.md']);
    const forward = computeWaves([first, second]);
    const reversed = computeWaves([second, first]);
    expect([...forward.entries()].sort()).toEqual([
      ['2026-10-01-foo', 0],
      ['2026-11-01-foo', 1],
    ]);
    expect([...reversed.entries()].sort()).toEqual([...forward.entries()].sort());
    expect(forward.has('foo')).toBe(false);

    const withClosedSameShort = computeWaves([
      task('2026-10-01-foo.md', [], 'done'),
      task('2026-11-01-foo.md'),
    ]);
    expect([...withClosedSameShort]).toEqual([['foo', 0]]);
  });

  test('a cycle is reported, not numbered', () => {
    const closed = [task('a.md', ['b.md'], 'done'), task('b.md', ['a.md'], 'done')];
    expect(inspectPlanGraph(closed)).toEqual(['dependency cycle: a.md -> b.md -> a.md']);
  });

  test('wave tables inside fenced code blocks are ignored', () => {
    const withFences = [
      '~~~markdown',
      '| Stage | Tasks |',
      '|---|---|',
      '| 9 | `fenced-tilde` |',
      '~~~',
      '````markdown',
      '```',
      '| Stage | Tasks |',
      '|---|---|',
      '| 8 | `fenced-nested` |',
      '```',
      '````',
      '',
      TABLE,
    ].join('\n');
    expect([...parseWaveTable(withFences, 'Stage')]).toEqual([
      ['a', [0]],
      ['b', [1]],
      ['c', [2]],
    ]);
  });
});

describe('the graph', () => {
  test('a cycle among handed-over tasks is still a cycle, two stages and a lost target are named', () => {
    const owned = { fields: { owner: 'somebody' } };
    const found = inspectPlanGraph([
      { ...task('a.md', ['b.md']), ...owned },
      { ...task('b.md', ['a.md']), ...owned },
      task('c.md', ['gone.md']),
      task('c.md', ['gone.md'], 'done'),
    ]).join('\n');
    expect(found).toContain('dependency cycle: a.md -> b.md -> a.md');
    expect(found).toContain('c.md: the task has more than one stage');
    expect(found).toContain('c.md: depends on unknown task gone.md');
  });
});

describe('counts', () => {
  test('a chain holds open ancestors only', () => {
    expect([...openChain(graph, '2026-11-01-c.md')].sort()).toEqual([
      '2026-11-01-a.md',
      '2026-11-01-b.md',
    ]);
  });

  test('a frozen task is no open task, stands in no wave and keeps its place in the total', () => {
    const frozen = task('2026-11-01-frozen.md', [], 'icebox');
    const tasks = [...graph, frozen];
    expect(countOf(tasks, { count: 'open' })).toBe(3);
    expect(countOf(tasks, { count: 'total' })).toBe(5);
    expect(computeWaves(tasks).has('frozen')).toBe(false);
  });

  test('an open task waiting for a frozen one is a finding, a frozen one is not', () => {
    const tasks = [
      task('2026-11-01-frozen.md', [], 'icebox'),
      task('2026-11-01-open.md', ['2026-11-01-frozen.md']),
      task('2026-11-01-other.md', ['2026-11-01-frozen.md'], 'icebox'),
    ];
    expect(inspectPlanGraph(tasks)).toEqual([
      '2026-11-01-open.md: depends on frozen task 2026-11-01-frozen.md',
    ]);
  });

  test('children are the typed members of a task', () => {
    const member = { ...task('2026-11-01-member.md'), parents: ['2026-11-01-a.md'] };
    expect(
      countOf([...graph, member], { count: 'children', of: '2026-11-01-a.md' }),
    ).toBe(1);
  });

  test('a written count equals the computed one and a lost sentence is a finding', () => {
    expect(inspectCount('doc', 'open 79', /open (\d+)/, [79])).toEqual([]);
    expect(inspectCount('doc', 'open 79', /open (\d+)/, [78])[0]).toContain(
      'written 79, computed 78',
    );
    expect(inspectCount('doc', 'none', /open (\d+)/, [78])[0]).toContain('is missing');
  });
});

describe('lifecycle', () => {
  test('done needs completed and no wait, open has not completed', () => {
    const done = task('d.md', [], 'done');
    expect(inspectPlanLifecycle([done]).join()).toContain('done task has no completed');
    const closed = { ...done, fields: { completed: '2026-11-02 23:31 +07:00' } };
    expect(inspectPlanLifecycle([closed])).toEqual([]);
    expect(
      inspectPlanLifecycle([
        { ...closed, fields: { ...closed.fields, 'waiting-on': ['x'] } },
      ]).join(),
    ).toContain('still has waiting-on');
    expect(
      inspectPlanLifecycle([
        { ...task('o.md'), fields: { completed: '2026-11-02 23:31 +07:00' } },
      ]).join(),
    ).toContain('open task has completed');
  });
});

test('a header is read for dependencies and typed membership, never a foreign reference', () => {
  const read = planTaskOf(
    'a.md',
    'planned',
    '---\ntitle: T\ndepends-on:\n  - b.md\n  - owner/repo:c.md\nrelated:\n  - docs/x.md\n  - ref: top.md\n    relation: part-of\n  - ref: near.md\n    relation: related\n---\n',
  );
  expect(read?.dependsOn).toEqual(['b.md']);
  expect(read?.parents).toEqual(['top.md']);
  expect(planTaskOf('b.md', 'planned', 'no header')).toBeNull();
});

async function project(open: number) {
  const root = await tempRoot('plan-numbers-');
  const planned = path.join(root, 'docs/backlog/planned');
  await mkdir(planned, { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
  const header = (extra: string) =>
    `---\ntitle: T\nstatus: planned\ncreated: 2026-11-01 10:00 +07:00\nupdated: 2026-11-01 10:00 +07:00\n${extra}---\n`;
  await writeFile(
    path.join(planned, '2026-11-01-top.md'),
    header('related:\n  - ref: 2026-11-01-plan.md\n    relation: part-of\n'),
  );
  await writeFile(
    path.join(planned, '2026-11-01-next.md'),
    header('depends-on:\n  - 2026-11-01-top.md\n'),
  );
  await writeFile(path.join(planned, '2026-11-01-plan.md'), header(''));
  await writeFile(
    path.join(root, 'plan.md'),
    `| Stage | Tasks |\n|---|---|\n| 0 | \`top\` |\n| 1 | \`next\` |\n\n1 child, ${open} open, 1 in the chain\n`,
  );
  await writeFile(
    path.join(root, 'numbers.json'),
    JSON.stringify({
      schema: 'plan-numbers/v1',
      outside: ['2026-11-01-plan.md'],
      waveTables: [{ document: 'plan.md', header: 'Stage' }],
      counts: [
        {
          document: 'plan.md',
          pattern: '(\\d+) child, (\\d+) open, (\\d+) in the chain',
          values: [
            { count: 'children', of: '2026-11-01-plan.md' },
            { count: 'open' },
            { count: 'chain', of: '2026-11-01-next.md' },
          ],
        },
      ],
    }),
  );
  return root;
}

async function cli(root: string) {
  const lines: string[] = [];
  const code = await runSemanticCli(
    ['plan-numbers', root, '--declaration', 'numbers.json'],
    {
      cwd: root,
      packageRoot: root,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    },
  );
  return { code, text: lines.join('\n') };
}

describe('the command', () => {
  test('a plan that agrees with its graph passes', async () => {
    expect(await cli(await project(3))).toEqual({
      code: 0,
      text: 'plan numbers agree with the graph: 3 tasks, 3 open',
    });
  });

  test('a stale number is named and exits 1', async () => {
    const { code, text } = await cli(await project(79));
    expect(code).toBe(1);
    expect(text).toContain('plan.md: written 1/79/1, computed 1/3/1');
  });

  test('a declaration that cannot be read exits 2, and a bad pattern is refused', async () => {
    const root = await project(3);
    await writeFile(path.join(root, 'numbers.json'), '{}');
    expect((await cli(root)).code).toBe(2);
    expect(
      PlanNumbersDeclarationSchema.safeParse({
        schema: 'plan-numbers/v1',
        counts: [{ document: 'a', pattern: '(', values: [{ count: 'open' }] }],
      }).success,
    ).toBe(false);
  });
  test('a misspelled backlog root is a refusal, not an empty backlog', async () => {
    const root = await project(3);
    await writeFile(
      path.join(root, 'numbers.json'),
      JSON.stringify({ schema: 'plan-numbers/v1', backlogRoots: ['docs/backlgo'] }),
    );
    const { code, text } = await cli(root);
    expect(code).toBe(2);
    expect(text).toContain('docs/backlgo: no backlog stage directory here');
  });

  test('a declared table that is gone is a finding even over no open task', async () => {
    expect(inspectWaveTable('doc', new Map(), new Map())[0]).toContain('no wave table');
  });

  test('the check is the module the command reads', async () => {
    const root = await project(3);
    const declaration = PlanNumbersDeclarationSchema.parse(
      JSON.parse(await Bun.file(path.join(root, 'numbers.json')).text()),
    );
    expect((await inspectPlanNumbers(root, declaration)).findings).toEqual([]);
  });

  test('open tasks sharing a short name across dates reject an ambiguous wave table and pass when disambiguated', async () => {
    const root = await tempRoot('plan-numbers-collision-');
    const planned = path.join(root, 'docs/backlog/planned');
    await mkdir(planned, { recursive: true });
    const header = (extra: string) =>
      `---\ntitle: T\nstatus: planned\ncreated: 2026-11-01 10:00 +07:00\nupdated: 2026-11-01 10:00 +07:00\n${extra}---\n`;
    await writeFile(path.join(planned, '2026-10-01-foo.md'), header(''));
    await writeFile(
      path.join(planned, '2026-11-01-foo.md'),
      header('depends-on:\n  - 2026-10-01-foo.md\n'),
    );
    await writeFile(
      path.join(root, 'numbers.json'),
      JSON.stringify({
        schema: 'plan-numbers/v1',
        waveTables: [{ document: 'plan.md', header: 'Stage' }],
      }),
    );

    await writeFile(
      path.join(root, 'plan.md'),
      '| Stage | Tasks |\n|---|---|\n| 1 | `foo` |\n',
    );
    const ambiguous = await cli(root);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.text).toContain('2026-10-01-foo is missing from the wave table');
    expect(ambiguous.text).toContain('2026-11-01-foo is missing from the wave table');
    expect(ambiguous.text).toContain(
      'foo is ambiguous across open tasks (2026-10-01-foo.md, 2026-11-01-foo.md)',
    );

    await writeFile(
      path.join(root, 'plan.md'),
      '| Stage | Tasks |\n|---|---|\n| 0 | `2026-10-01-foo` |\n| 1 | `2026-11-01-foo` |\n',
    );
    const disambiguated = await cli(root);
    expect(disambiguated.code).toBe(0);
    expect(disambiguated.text).toBe('plan numbers agree with the graph: 2 tasks, 2 open');
  });
});
