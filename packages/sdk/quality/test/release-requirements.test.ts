import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import {
  RELEASE_REQUIREMENTS_CONFORMANCE,
  ReleaseRequirementSchema,
  type ReleaseRequirementsConformanceCase,
  type ReleaseRequirementsResult,
  ReleaseRequirementsResultSchema,
  readReleaseRequirements,
} from 'stitchdevkit/quality/requirements';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { inspectReleaseRequirements } from '../src/backlog-release-requirements.ts';

const tempRoot = temporaryRoots();

function check(
  result: ReleaseRequirementsResult,
  expected: ReleaseRequirementsConformanceCase['expected'],
) {
  expect(ReleaseRequirementsResultSchema.safeParse(result).success).toBe(true);
  expect(result.status).toBe(expected.status);
  if (expected.status === 'invalid') {
    if (result.status !== 'invalid') throw Error('Expected refusal');
    expect(result.issues.map((issue) => issue.reason)).toContain(expected.reason);
  } else expect(result).toEqual(expected);
}

test.each([...RELEASE_REQUIREMENTS_CONFORMANCE])(
  '$name: public API and quality share conformance',
  (fixture) => {
    const result = readReleaseRequirements(fixture.frontmatter);
    check(result, fixture.expected);
    const findings = inspectReleaseRequirements(
      'task.md',
      `---\n${fixture.frontmatter}\n---\n`,
    );
    expect(findings).toEqual(
      result.status === 'invalid'
        ? result.issues.map((issue) => ({
            file: 'task.md',
            line: issue.line + 1,
            token: issue.field,
            reason: issue.reason,
            hint: issue.message,
            repairable: false,
          }))
        : [],
    );
  },
);

test('exact semver supports prerelease/build but rejects ranges and malformed identifiers', () => {
  const coordinates = {
    task: '2026-09-01-a.md',
    project: 'a',
    registry: 'npm',
    package: 'a',
  };
  for (const version of ['0.0.0', '2.0.0-rc.1', '2.0.0-0', '2.0.0-01a+001.build'])
    expect(ReleaseRequirementSchema.safeParse({ ...coordinates, version }).success).toBe(
      true,
    );
  for (const version of [
    '01.0.0',
    '1.0',
    '1.0.0-01',
    '1.0.0-a.01',
    '1.0.0-',
    'v1.0.0',
    '*',
    'latest',
    '>=1.0.0',
    ' 1.0.0',
  ])
    expect(ReleaseRequirementSchema.safeParse({ ...coordinates, version }).success).toBe(
      false,
    );
});

test('all syntax failures remain invalid and positions point into the input', () => {
  const result = readReleaseRequirements('title: example\nrelease-requirements: [');
  expect(result.status).toBe('invalid');
  if (result.status !== 'invalid') throw Error('Expected syntax error');
  expect(result.issues[0]).toMatchObject({
    line: 2,
    reason: 'release-requirements-invalid-yaml',
  });
  for (const input of ['title: [', 'release-requirements: [1,', '---\na: 1\n---\na: 2'])
    expect(readReleaseRequirements(input).status).toBe('invalid');
});

test('the real backlog inspector diagnoses malformed YAML without changing the document', async () => {
  const root = await tempRoot('release-requirements-');
  const relative = 'docs/backlog/inbox/2026-09-27-reader.md';
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  const text = '---\ntitle: reader\nstatus: inbox\nrelease-requirements: [{broken\n---\n';
  await writeFile(file, text);
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      file: relative,
      reason: 'frontmatter-unparseable',
    }),
  );
  expect(await readFile(file, 'utf8')).toBe(text);
});

test('browser-target public bundle executes every fixture without Bun, Node or filesystem', async () => {
  const root = await tempRoot('release-requirements-browser-');
  const output = path.join(root, 'browser.js');
  await requireProcess(
    [
      'bun',
      'build',
      fileURLToPath(import.meta.resolve('stitchdevkit/quality/requirements')),
      '--target=browser',
      '--format=cjs',
      '--outfile',
      output,
    ],
    root,
  );
  const bytes = await readFile(output, 'utf8');
  expect(bytes).not.toMatch(/(?:require\(|from\s*)["'](?:node:|bun["'])/);
  const exported = {};
  const context = createContext({
    exports: exported,
    module: { exports: exported },
  });
  expect(
    runInContext('[typeof Bun, typeof process, typeof require].join(",")', context),
  ).toBe('undefined,undefined,undefined');
  // A forbidden runtime access must really fail in this harness.
  expect(() => runInContext('Bun.YAML.parse("a: 1")', context)).toThrow();
  runInContext(bytes, context, { timeout: 5000 });
  for (const fixture of RELEASE_REQUIREMENTS_CONFORMANCE) {
    const json: unknown = runInContext(
      `JSON.stringify(module.exports.readReleaseRequirements(${JSON.stringify(fixture.frontmatter)}))`,
      context,
      { timeout: 1000 },
    );
    if (typeof json !== 'string') throw Error('Expected a JSON result');
    check(ReleaseRequirementsResultSchema.parse(JSON.parse(json)), fixture.expected);
  }
});
