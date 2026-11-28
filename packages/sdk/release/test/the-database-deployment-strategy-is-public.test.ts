import { expect, test } from 'bun:test';
import { databaseDeploymentStrategy } from 'stitchdevkit/release';
import type { AdapterMigrationSafety } from '../src/contract/database-adapters.ts';
import {
  type DatabaseDeploymentStrategy,
  databaseDeploymentStrategy as engine,
} from '../src/plan/database-deployment-strategy.ts';

/*
 * A project that owns migrations asks, in its own tests, which way the engine will take them. It
 * used to import the engine's file by its path inside the installed package, which no declaration
 * describes. The question has a public answer, and it is the engine's own.
 */
type Compatibility = 'legacy-undetermined' | 'online-compatible' | 'maintenance-required';
const safety = (
  migration: string,
  compatibility: Compatibility,
): AdapterMigrationSafety => ({
  migration,
  basis: 'compatibility-verdict',
  reason: null,
  compatibility,
});

test('the package answers with the function the engine calls', () => {
  expect(databaseDeploymentStrategy).toBe(engine);
});

test('no pending migration is online, unclassified ones are legacy, classified ones choose', () => {
  const strategy = (kinds: Compatibility[]) =>
    databaseDeploymentStrategy(
      kinds.map((_, index) => `m${index}`),
      kinds.map((kind, index) => safety(`m${index}`, kind)),
    );
  const answers: DatabaseDeploymentStrategy[] = [
    strategy([]),
    databaseDeploymentStrategy(['a'], []),
    strategy(['legacy-undetermined']),
    strategy(['online-compatible', 'online-compatible']),
    strategy(['online-compatible', 'maintenance-required']),
  ];
  expect(answers).toEqual(['online', 'legacy', 'legacy', 'online', 'maintenance']);
  /* A migration left unclassified beside classified ones is refused, never guessed. */
  expect(() => strategy(['online-compatible', 'legacy-undetermined'])).toThrow(
    'every pending migration must be classified',
  );
});
