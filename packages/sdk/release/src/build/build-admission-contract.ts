import { z } from 'zod';
import { BuildResourceClassSchema } from './build-resource-policy.ts';

export const BuildWaitReasonSchema = z.enum(['capacity', 'serving-headroom']);
export type BuildWaitReason = z.infer<typeof BuildWaitReasonSchema>;
const Milliseconds = z.number().int().nonnegative();

const Waiting = z.strictObject({
  status: z.literal('waiting'),
  reason: BuildWaitReasonSchema,
});
const Admitted = z.strictObject({
  status: z.literal('admitted'),
  waitMs: Milliseconds,
});

/** Guard-owned records, never decoded from application command output. */
export const BuildAdmissionTurnRecordSchema = z.discriminatedUnion('status', [
  Waiting,
  Admitted,
  z.strictObject({ status: z.literal('finished'), durationMs: Milliseconds }),
]);

export const BuildAdmissionNoticeSchema = z.discriminatedUnion('status', [
  Waiting,
  Admitted,
  z.strictObject({
    status: z.literal('refused'),
    reason: BuildWaitReasonSchema,
    waitMs: Milliseconds,
  }),
  z.strictObject({ status: z.literal('cancelled') }),
]);
export type BuildAdmissionNotice = z.infer<typeof BuildAdmissionNoticeSchema>;

export const BuildAdmissionContextSchema = z.strictObject({
  commandId: z.uuid(),
  className: BuildResourceClassSchema,
  notice: BuildAdmissionNoticeSchema,
});
export type BuildAdmissionContext = z.infer<typeof BuildAdmissionContextSchema>;

export function describeBuildWaitReason(reason: BuildWaitReason): string {
  return reason === 'capacity'
    ? 'all slots are occupied'
    : 'the node is preserving its serving memory reserve';
}
