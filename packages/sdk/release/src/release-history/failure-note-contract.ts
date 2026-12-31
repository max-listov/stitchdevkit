import { z } from 'zod';
import {
  contractNonEmptyString,
  contractString,
  contractUtcInstant,
} from '../contract/node-contract-primitives.ts';
import {
  contractArray,
  contractNullable,
  contractObject,
  contractPrimitive,
  type WriterOf,
} from '../contract/node-contract-shape.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';

const uuid = <T extends z.ZodType>(schema: T) =>
  contractPrimitive(schema, { type: 'string', minLength: 36, maxLength: 36 });

const WithdrawalContract = contractObject({
  why: contractString({ min: 1, max: 4_000 }),
  who: contractNullable(contractNonEmptyString(256)),
  at: contractUtcInstant(),
});

/**
 * Why a release failed, in the words of whoever found out, and what is done about it. A release may have
 * several: the cause is written once it is known and the action when it is decided.
 */
export const ReleaseFailureNoteContract = contractObject({
  id: uuid(z.uuid()),
  /** The `id` of the release it explains. The history may not have the release itself. */
  release: uuid(ReleaseInvocationIdSchema),
  cause: contractString({ min: 1, max: 8_000 }),
  /** What is done about it: a fix, a task, or a decision to leave it with the reason. */
  action: contractNullable(contractString({ min: 1, max: 8_000 })),
  tasks: contractArray(contractNonEmptyString(512)),
  who: contractNullable(contractNonEmptyString(256)),
  at: contractUtcInstant(),
  /** Present once the note was taken back: a reader that has it removes it. */
  withdrawn: contractNullable(WithdrawalContract),
});
export type ReleaseFailureNote = WriterOf<typeof ReleaseFailureNoteContract>;
/** What lies on disk may have been written by a later version. */
export const StoredFailureNoteSchema = ReleaseFailureNoteContract.writer
  .strip()
  .extend({ withdrawn: WithdrawalContract.writer.strip().nullable() });
export const ReleaseFailureNoteSchema = ReleaseFailureNoteContract.writer;
