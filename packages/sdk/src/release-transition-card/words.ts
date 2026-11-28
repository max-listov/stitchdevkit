import { z } from 'zod';

const phrase = z.string().min(1).max(256);

/**
 * Every phrase a card can say. A phrase is data: `{ms}` in the two measurement phrases is the only
 * placeholder, so a vocabulary is stored, validated and overridden like any other declaration.
 */
export const ReleaseCardWordsSchema = z.strictObject({
  released: phrase,
  rolledBack: phrase,
  recovered: phrase,
  failed: phrase,
  rejected: phrase,
  noOp: phrase,
  rolledBackAfterFailure: phrase,
  unknownVersion: phrase,
  unchanged: phrase,
  switchUnknown: phrase,
  unverified: phrase,
  previous: phrase,
  servingUnknown: phrase,
  stage: phrase,
  stageUnknown: phrase,
  summaryUnknown: phrase,
  previousServing: phrase,
  nothingChanged: phrase,
  newServing: phrase,
  newUnverified: phrase,
  impactUnknown: phrase,
  interruption: phrase,
  noneObserved: phrase,
  measured: phrase,
  resolution: phrase,
  notMeasured: phrase,
  incomplete: phrase,
  unavailable: phrase,
  observerFailed: phrase,
});
export type ReleaseCardWords = z.infer<typeof ReleaseCardWordsSchema>;

/** The package's own phrases: it speaks English, and a project in another language brings its words. */
const ENGLISH: ReleaseCardWords = {
  released: 'Release verified',
  rolledBack: 'Rollback verified',
  recovered: 'Release incident resolved',
  failed: 'Release failed',
  rejected: 'Release rejected',
  noOp: 'Release changed nothing',
  rolledBackAfterFailure: 'Rolled back after the failure',
  unknownVersion: 'version unconfirmed',
  unchanged: 'unchanged',
  switchUnknown: 'switch unconfirmed',
  unverified: 'unverified',
  previous: 'previous',
  servingUnknown: 'serving version unconfirmed',
  stage: 'Stopped at',
  stageUnknown: 'stage unconfirmed',
  summaryUnknown: 'Release summary unavailable',
  previousServing: 'The previous version kept serving',
  nothingChanged: 'Serving state did not change',
  newServing: 'The new version was confirmed serving',
  newUnverified: 'The new version serves without final verification',
  impactUnknown: 'Serving state is unconfirmed',
  interruption: 'Interruption',
  noneObserved: 'none observed',
  measured: 'at most {ms} ms on the observed grid',
  resolution: 'sample interval {ms} ms',
  notMeasured: 'Interruption was not measured',
  incomplete: 'Interruption measurement is incomplete',
  unavailable: 'Interruption measurement is unavailable',
  observerFailed: 'Interruption observation failed',
};

/** The built-in phrases with the project's own laid over them. */
export function releaseCardWords(
  overrides: Partial<ReleaseCardWords> = {},
): ReleaseCardWords {
  return ReleaseCardWordsSchema.parse({
    ...ENGLISH,
    ...Object.fromEntries(
      Object.entries(overrides).filter(([, value]) => value !== undefined),
    ),
  });
}
