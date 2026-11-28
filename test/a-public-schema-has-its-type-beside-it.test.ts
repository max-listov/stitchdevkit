import { expect, test } from 'bun:test';
import {
  CORE_ROOT,
  type PublicList,
  QUALITY_ROOT,
  RUNTIME_ROOT,
} from './public-export-lists.ts';
import { RELEASE_ROOT } from './public-export-lists-release.ts';

/*
 * A schema is exported as the Zod object the application composes, and the type it produces is exported
 * beside it under the name without the suffix. A consumer that names what a schema produces then writes
 * `ReleaseProject` and never `z.infer<typeof ReleaseProjectSchema>` next to a second copy of its form.
 */
const ROOTS: ReadonlyArray<readonly [string, PublicList]> = [
  ['stitchdevkit', CORE_ROOT],
  ['stitchdevkit/runtime', RUNTIME_ROOT],
  ['stitchdevkit/quality', QUALITY_ROOT],
  ['stitchdevkit/release', RELEASE_ROOT],
];

function schemasWithoutType(list: PublicList): string[] {
  const names = new Set(Object.keys(list));
  return [...names]
    .filter(
      (name) => name.endsWith('Schema') && !names.has(name.slice(0, -'Schema'.length)),
    )
    .sort();
}

test('every public schema is exported with the type it produces beside it', () => {
  expect(
    Object.fromEntries(ROOTS.map(([root, list]) => [root, schemasWithoutType(list)])),
  ).toEqual(Object.fromEntries(ROOTS.map(([root]) => [root, []])));
});

test('a schema without its type is named, and a pair is not', () => {
  expect(schemasWithoutType({ ReleaseProjectSchema: null })).toEqual([
    'ReleaseProjectSchema',
  ]);
  expect(
    schemasWithoutType({ ReleaseProjectSchema: null, ReleaseProject: null }),
  ).toEqual([]);
});
