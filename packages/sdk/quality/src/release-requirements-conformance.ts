import type {
  ReleaseRequirement,
  ReleaseRequirementsIssue,
} from './release-requirements.ts';

const requirement: ReleaseRequirement = {
  task: 'acme/library:2026-09-01-feature.md',
  project: 'library',
  registry: 'npm',
  package: '@acme/library',
  version: '2.0.0',
};
const taskResult: ReleaseRequirement = {
  task: 'acme/library:2026-09-01-feature.md',
  project: 'library',
  registry: 'npm',
  package: '@acme/library',
  requires: 'task-result',
  result: {
    task: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
    implementationId: '80ae9a20-0a74-4baf-984f-cec97c0aa064',
  },
};
const workItemRequirement: ReleaseRequirement = {
  task: 'acme/library:2026-09-01-feature.md',
  project: 'library',
  registry: 'npm',
  package: '@acme/library',
  requires: 'work-item',
  workItem: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
};
const edge = `depends-on: ${requirement.task}`;
const flow = `{task: '${requirement.task}', project: library, registry: npm, package: '@acme/library', version: 2.0.0}`;
const block = `release-requirements:
  - task: '${requirement.task}'
    project: library
    registry: npm
    package: '@acme/library'
    version: 2.0.0`;

export type ReleaseRequirementsConformanceCase = {
  name: string;
  frontmatter: string;
  expected:
    | { status: 'absent' }
    | { status: 'valid'; requirements: ReleaseRequirement[] }
    | { status: 'invalid'; reason: ReleaseRequirementsIssue['reason'] };
};
const valid = (
  name: string,
  frontmatter: string,
): ReleaseRequirementsConformanceCase => ({
  name,
  frontmatter,
  expected: { status: 'valid', requirements: [requirement] },
});
const invalid = (
  name: string,
  frontmatter: string,
  reason: ReleaseRequirementsIssue['reason'],
): ReleaseRequirementsConformanceCase => ({
  name,
  frontmatter,
  expected: { status: 'invalid', reason },
});

/** Portable, synthetic cases for consumers replacing their own parser and validator. */
export const RELEASE_REQUIREMENTS_CONFORMANCE: readonly ReleaseRequirementsConformanceCase[] =
  [
    {
      name: 'absent',
      frontmatter: 'title: No publication needed',
      expected: { status: 'absent' },
    },
    { name: 'empty header', frontmatter: '', expected: { status: 'absent' } },
    {
      name: 'task result without future version',
      frontmatter: `${edge}\nrelease-requirements: [${JSON.stringify(taskResult)}]`,
      expected: { status: 'valid', requirements: [taskResult] },
    },
    {
      name: 'work item without future version or implementation id',
      frontmatter: `${edge}\nrelease-requirements: [${JSON.stringify(workItemRequirement)}]`,
      expected: { status: 'valid', requirements: [workItemRequirement] },
    },
    {
      name: 'multiple modes and packages',
      frontmatter: `${edge}\nrelease-requirements: [${JSON.stringify(taskResult)}, ${JSON.stringify({ ...requirement, package: '@acme/second' })}]`,
      expected: {
        status: 'valid',
        requirements: [taskResult, { ...requirement, package: '@acme/second' }],
      },
    },
    valid('block', `${edge}\n${block}`),
    valid('flow', `${edge}\nrelease-requirements: [${flow}]`),
    valid(
      'flow header',
      `{depends-on: '${requirement.task}', release-requirements: [${flow}]}`,
    ),
    valid(
      'quoted keys and comments',
      `"depends-on": ['${requirement.task}'] # edge\n"release-requirements": [${flow}] # publication`,
    ),
    valid(
      'CRLF and block dependency',
      `depends-on:\r\n  - '${requirement.task}'\r\n${block.replaceAll('\n', '\r\n')}`,
    ),
    valid('blocked-by', `blocked-by: '${requirement.task}'\n${block}`),
    valid(
      'comma and semicolon dependencies',
      `depends-on: 'phase; ${requirement.task}, another-phase'\n${block}`,
    ),
    valid(
      'quoted punctuation is not a duplicate key',
      `title: '{registry: first, registry: second} # text'\n${edge}\n${block}`,
    ),
    valid(
      'alias',
      `dependency: &edge '${requirement.task}'\ndepends-on: *edge\n${block}`,
    ),
    invalid(
      'block duplicate',
      `${edge}\n${block}\n    registry: npm`,
      'release-requirement-duplicate-field',
    ),
    invalid(
      'flow duplicate',
      `${edge}\nrelease-requirements: [${flow.replace('registry: npm', "registry: npm, 'registry': other")}]`,
      'release-requirement-duplicate-field',
    ),
    invalid(
      'top-level duplicate',
      `${edge}\n${edge}\n${block}`,
      'release-requirement-duplicate-field',
    ),
    invalid(
      'malformed YAML',
      `${edge}\nrelease-requirements: [{broken`,
      'release-requirements-invalid-yaml',
    ),
    invalid(
      'unresolved alias',
      `depends-on: *missing\n${block}`,
      'release-requirements-invalid-yaml',
    ),
    invalid(
      'unknown tag',
      `${edge}\n${block.replace('project: library', 'project: !custom library')}`,
      'release-requirements-invalid-yaml',
    ),
    invalid('scalar header', 'hello', 'release-requirements-invalid-yaml'),
    invalid(
      'null field',
      `${edge}\nrelease-requirements: null`,
      'release-requirements-not-a-list',
    ),
    invalid(
      'empty list',
      `${edge}\nrelease-requirements: []`,
      'release-requirements-not-a-list',
    ),
    invalid(
      'mapping instead of list',
      `${edge}\nrelease-requirements: ${flow}`,
      'release-requirements-not-a-list',
    ),
    invalid(
      'wrong coordinate type',
      `${edge}\n${block.replace('project: library', 'project: 7')}`,
      'release-requirement-invalid',
    ),
    invalid(
      'missing coordinate',
      `${edge}\n${block.replace('    registry: npm\n', '')}`,
      'release-requirement-invalid',
    ),
    invalid(
      'unknown coordinate',
      `${edge}\n${block}\n    extra: true`,
      'release-requirement-invalid',
    ),
    invalid(
      'range',
      `${edge}\n${block.replace('2.0.0', '^2.0.0')}`,
      'release-requirement-invalid',
    ),
    invalid(
      'numeric prerelease leading zero',
      `${edge}\n${block.replace('2.0.0', '2.0.0-01')}`,
      'release-requirement-invalid',
    ),
    invalid('missing edge', block, 'release-requirement-missing-edge'),
    invalid(
      'non-task edge',
      'depends-on: phase\nrelease-requirements: [{task: phase, project: library, registry: npm, package: library, version: 2.0.0}]',
      'release-requirement-missing-edge',
    ),
    invalid(
      'dependency wrong type',
      `depends-on: 7\n${block}`,
      'release-requirements-invalid-dependencies',
    ),
  ];
