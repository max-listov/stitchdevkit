import type { VocabularyWords } from '../document-vocabulary.ts';

/**
 * The ready English vocabulary of task and journal markup.
 *
 * Data only: what each canonical key is written as in an English document. The first
 * spelling of a key is the one a writer uses; the others are read as the same key.
 */
export const en: VocabularyWords = {
  origin: 'Origin',
  why: 'Why',
  result: 'Result',
  plan: 'Plan',
  acceptance: 'Acceptance',
  done: 'Done',
  verified: 'Verified',
  otherwise: 'Otherwise',
  rollout: 'Rollout',
  moved: 'Moved',
  rejected: 'Rejected',
  slice: 'Slice',
  audit: 'Audit',
  epochSummary: ['Epoch summary', 'Final record'],
  epochReleases: 'Epoch releases',
  epochAttribution: {
    openedBy: 'opened by',
    conductedBy: 'conducted by',
    closedBy: 'closed by',
  },
  placeholders: [
    'ok',
    'okay',
    'todo',
    'tbd',
    'n/a',
    'na',
    'done',
    'yes',
    'see above',
    'as above',
  ],
  transferStopWords: [
    'next',
    'task',
    'item',
    'work',
    'check',
    'later',
    'follow',
    'with',
    'from',
    'that',
    'this',
  ],
  absentModel: [
    'unknown',
    'unspecified',
    'unreported',
    'undisclosed',
    'not reported',
    'not provided',
    'not available',
    'not specified',
    'n/a',
    'none',
    'null',
    'tbd',
  ],
  ownerWitness: {
    who: ['owner'],
    verbs: [
      ...['saw', 'seen', 'looked', 'tried', 'used', 'checked'],
      ...['liked', 'happy', 'pleased', 'satisfied'],
    ],
    waited: [
      ...['see', 'sees', 'look', 'looks', 'try', 'tries', 'use', 'uses'],
      ...['like', 'likes', 'check', 'checks'],
    ],
  },
  researchItem: { task: 'Task', before: 'Before', after: 'After' },
  checkList: {
    from: 'From',
    how: 'Check',
    afterRelease: 'After the release',
    returned: 'Returned',
  },
};
