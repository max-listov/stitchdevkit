/**
 * Example: composing typed HTTP readiness probes and runtime state root resolution.
 * Run: `bun examples/release-project.ts`
 */
import { createHttpProbe, createJsonProbe } from 'stitchdevkit/release';
import { ReleaseTransitionSchema } from 'stitchdevkit/release-transition';
import { applicationStateRoot } from 'stitchdevkit/runtime';

export const exampleProbes = [
  createHttpProbe({
    id: 'health',
    url: 'http://127.0.0.1:3000/health',
    expectedStatus: 200,
    phase: 'post-activation',
  }),
  createJsonProbe({
    id: 'version',
    url: 'http://127.0.0.1:3000/version',
    expectedStatus: 200,
    equals: { ok: true },
    phase: 'post-activation',
  }),
];

export const exampleStateRoot = applicationStateRoot({
  development: '/tmp/example-api-state',
});

if (import.meta.main) {
  console.log(
    JSON.stringify(
      {
        probes: exampleProbes.map((probe) => ({ id: probe.id, phase: probe.phase })),
        stateRoot: exampleStateRoot,
        transitionSchema: ReleaseTransitionSchema.description ?? 'release-transition/v4',
      },
      null,
      2,
    ),
  );
}
