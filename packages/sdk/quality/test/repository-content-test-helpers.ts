import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import type { RepositoryContentInspectionInput } from '../src/repository-content.ts';

export async function createRepositoryContentFixture(
  tempRoot: TemporaryRoot,
): Promise<RepositoryContentInspectionInput> {
  const root = await tempRoot('repository-content-');
  await mkdir(path.join(root, 'docs/backlog'), { recursive: true });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(root, 'docs/backlog/task.md'), 'internal work');
  return {
    root,
    declaration: PassportSchema.parse({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example-library',
        policy: 'own-private',
      },
      layout: {
        documentationRoots: {
          values: ['docs'],
          reason: 'the content receipt pins the inspected documentation scope',
        },
        backlogRoots: {
          values: ['docs/backlog'],
          reason: 'the content receipt pins the inspected backlog scope',
        },
        surfaces: [
          { path: 'src', classification: 'deliverable' },
          { path: 'docs', classification: 'internal' },
        ],
      },
      rules: { deferred: {} },
    }),
    registeredRepositoryIds: ['example-library'],
  };
}

/** The fixture always declares a layout; this says so once, loudly if it stops. */
export function layoutOf(input: RepositoryContentInspectionInput): {
  documentationRoots: string[];
  backlogRoots: string[];
  surfaces: {
    path: string;
    classification: 'deliverable' | 'internal' | 'unclassified';
  }[];
} {
  /* The live object, not a re-parse: these tests vary the fixture in place. */
  const { layout } = input.declaration;
  if (!layout?.documentationRoots || !layout.backlogRoots || !layout.surfaces) {
    throw new Error('fixture declares no layout');
  }
  return {
    documentationRoots: Array.isArray(layout.documentationRoots)
      ? layout.documentationRoots
      : layout.documentationRoots.values,
    backlogRoots: Array.isArray(layout.backlogRoots)
      ? layout.backlogRoots
      : layout.backlogRoots.values,
    surfaces: layout.surfaces,
  };
}
