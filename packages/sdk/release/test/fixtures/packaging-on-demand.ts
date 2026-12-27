import type { BunPlugin } from 'bun';

/**
 * Leaves StitchKit's packaging out of a program built for the tests, and loads it from
 * `packagingPath` at the first call. A release program starts thousands of times in a run and hardly
 * ever packages native files, while loading that module takes about a seventh of its start.
 */
export function packagingOnDemand(packagingPath: string): BunPlugin {
  const file = JSON.stringify(packagingPath);
  return {
    name: 'stitchkit-packaging-on-demand',
    setup(build) {
      build.onResolve({ filter: /^stitchkit\/files\/packaging$/ }, () => ({
        path: packagingPath,
        namespace: 'packaging-on-demand',
      }));
      build.onLoad({ filter: /./, namespace: 'packaging-on-demand' }, () => ({
        loader: 'js',
        contents: ['createNativePackaging', 'inspectNativeArtifact']
          .map(
            (name) =>
              `export const ${name} = (...given) => import.meta.require(${file}).${name}(...given);`,
          )
          .join('\n'),
      }));
    },
  };
}
