import { z } from 'zod';

export const HostAppFailureEventCursorSchema = z
  .string()
  .regex(/^haf1_[A-Za-z0-9_-]{32,96}$/);

export const NodeReleaseObservationCursorSchema = z
  .string()
  .regex(/^nro1_[A-Za-z0-9_-]{43}$/);

export const NodeReleaseReceiptReferenceSchema = z
  .string()
  .regex(/^nrr1_[A-Za-z0-9_-]{43}$/);

export const NodeReleaseLogReferenceSchema = z.string().regex(/^nrl1_[A-Za-z0-9_-]{43}$/);

export const NodeReleaseLogCursorSchema = z.string().regex(/^nlc1_[A-Za-z0-9_-]{43}$/);
