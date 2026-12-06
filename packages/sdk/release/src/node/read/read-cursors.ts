import { z } from 'zod';

export const HostAppFailureEventCursorSchema = z
  .string()
  .regex(/^haf1_[A-Za-z0-9_-]{32,96}$/);
export type HostAppFailureEventCursor = z.infer<typeof HostAppFailureEventCursorSchema>;

export const NodeReleaseObservationCursorSchema = z
  .string()
  .regex(/^nro1_[A-Za-z0-9_-]{43}$/);
export type NodeReleaseObservationCursor = z.infer<
  typeof NodeReleaseObservationCursorSchema
>;

export const NodeReleaseReceiptReferenceSchema = z
  .string()
  .regex(/^nrr1_[A-Za-z0-9_-]{43}$/);
export type NodeReleaseReceiptReference = z.infer<
  typeof NodeReleaseReceiptReferenceSchema
>;

export const NodeReleaseLogReferenceSchema = z.string().regex(/^nrl1_[A-Za-z0-9_-]{43}$/);
export type NodeReleaseLogReference = z.infer<typeof NodeReleaseLogReferenceSchema>;

export const NodeReleaseLogCursorSchema = z.string().regex(/^nlc1_[A-Za-z0-9_-]{43}$/);
export type NodeReleaseLogCursor = z.infer<typeof NodeReleaseLogCursorSchema>;

export const ReleaseLiveLogReferenceSchema = z.string().regex(/^rlf1_[A-Za-z0-9_-]{43}$/);
export type ReleaseLiveLogReference = z.infer<typeof ReleaseLiveLogReferenceSchema>;

export const NodeReleaseLiveLogCursorSchema = z
  .string()
  .regex(/^nfc1_[A-Za-z0-9_-]{43}$/);
export type NodeReleaseLiveLogCursor = z.infer<typeof NodeReleaseLiveLogCursorSchema>;
