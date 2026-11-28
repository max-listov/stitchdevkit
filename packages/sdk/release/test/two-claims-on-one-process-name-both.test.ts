import { describe, expect, test } from 'bun:test';
import type { RuntimeAttribution } from '../src/contract/runtime-attribution.ts';
import { resolveRuntimeAttribution } from '../src/runtime/target/attribution.ts';

/*
 * Two declarations that disagree about whose a process is are a conflict, never a choice:
 * picking one would hide the other, and the operator would act on half the evidence. So the
 * resolution names no product and keeps every source that spoke, whichever pair it is.
 */

type Source = RuntimeAttribution['provenance'][number]['source'];

/** The sources that can name a product; a repository passport cannot. */
const PRODUCT_SOURCES: Source[] = [
  'runtime-definition',
  'deployment-catalog',
  'installation-declaration',
];

function claim(
  source: Source,
  repositoryId: string,
  identity: string,
): RuntimeAttribution {
  return {
    status: 'declared',
    product: {
      repositoryId,
      identity: {
        schemaVersion: 1,
        projectId: 'example',
        deploymentId: 'primary',
        environment: 'production',
      },
      role: 'api',
      releaseSha: null,
    },
    provenance: [{ source, identity, revision: 1 }],
  };
}

const pairs = PRODUCT_SOURCES.flatMap((first, index) =>
  PRODUCT_SOURCES.slice(index).map((second): [Source, Source] => [first, second]),
);

describe('two claims on one process', () => {
  test.each(pairs)(
    '%s and %s that disagree are a conflict naming both',
    (first, second) => {
      const one = claim(first, 'example/one', `${first}/a`);
      const other = claim(second, 'example/other', `${second}/b`);
      for (const claims of [
        [one, other],
        [other, one],
      ]) {
        const resolved = resolveRuntimeAttribution(claims);
        expect(resolved.status).toBe('conflict');
        expect(resolved.product).toBeNull();
        expect(resolved.provenance).toEqual(
          expect.arrayContaining([...one.provenance, ...other.provenance]),
        );
        expect(resolved.provenance).toHaveLength(2);
      }
    },
  );

  test.each(pairs)('%s and %s that agree are one declared product', (first, second) => {
    const resolved = resolveRuntimeAttribution([
      claim(first, 'example/one', `${first}/a`),
      claim(second, 'example/one', `${second}/b`),
    ]);
    expect(resolved.status).toBe('declared');
    expect(resolved.product?.repositoryId).toBe('example/one');
    expect(resolved.provenance).toHaveLength(2);
  });

  test('a claim that is already a conflict keeps the resolution a conflict', () => {
    const resolved = resolveRuntimeAttribution([
      claim('runtime-definition', 'example/one', 'runtime-definition/a'),
      {
        status: 'conflict',
        product: null,
        provenance: [
          { source: 'deployment-catalog', identity: 'catalog/b', revision: 2 },
        ],
      },
    ]);
    expect(resolved.status).toBe('conflict');
    expect(resolved.product).toBeNull();
    expect(resolved.provenance.map((item) => item.source)).toEqual([
      'runtime-definition',
      'deployment-catalog',
    ]);
  });
});
