import { expect, test } from 'bun:test';
import {
  type ConductedPublication,
  type ConductedStage,
  commandPublicationJournal,
  conductPublication,
} from 'stitchdevkit/release/publication';

/** A consumer's release pipeline reaches the engine by this public path, never by a file of the package. */
test('the publication engine is imported from its public subpath', () => {
  expect(typeof conductPublication).toBe('function');
  expect(typeof commandPublicationJournal).toBe('function');
  const stage: ConductedStage = { name: 'gate', run: async () => {} };
  const planned: Pick<ConductedPublication, 'stages' | 'publishStage'> = {
    stages: ['gate'],
    publishStage: 'gate',
  };
  expect(stage.name).toBe('gate');
  expect(planned.stages).toEqual(['gate']);
});
