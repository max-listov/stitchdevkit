import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

export const APPS_CONTROL_RECORD_SCHEMA = 'apps-control-record/v1';

/** What an operator can do to an application on its node, whichever surface asks. */
export const AppsControlActionSchema = z.enum(['start', 'stop', 'restart', 'remove']);
export type AppsControlAction = z.infer<typeof AppsControlActionSchema>;

/**
 * Where the request was made: the console (`devkit apps`), the stand's own commands (`devkit dev`),
 * an ad-hoc process (`devkit process`), the catalog restart (`devkit apps restart`), a typed call,
 * the node's park and wake (`node-dev-stand`), or DevKit itself parking an idle stand (`auto-park`).
 * Historical `'quick-run'` remains readable for retained `apps-control.jsonl` records.
 */
export const AppsControlSurfaceSchema = z.enum([
  'apps-console',
  'devkit-dev',
  'devkit-process',
  'quick-run',
  'apps-restart',
  'typed-call',
  'node-dev-stand',
  'auto-park',
]);
export type AppsControlSurface = z.infer<typeof AppsControlSurfaceSchema>;

export const AppsControlOutcomeSchema = z.enum([
  'ok',
  'failed',
  'cancelled',
  'unsupported',
  'refused',
]);
export type AppsControlOutcome = z.infer<typeof AppsControlOutcomeSchema>;

const Text = (max: number) => z.string().min(1).max(max);

/** The application the request names: a stand, an ad-hoc process, a deployment, or bare units. */
export const AppsControlTargetSchema = z.strictObject({
  kind: z.enum(['dev-stand', 'ad-hoc', 'quick-run', 'deployment', 'units']),
  id: Text(256),
  roles: z.array(Text(128)).max(64),
  units: z.array(Text(256)).max(64),
});
export type AppsControlTarget = z.infer<typeof AppsControlTargetSchema>;

/**
 * The process that asked, as the node saw it: which machine, which account, which directory,
 * from which terminal, and over which SSH connection when it came over one.
 */
export const AppsControlOriginSchema = z.strictObject({
  host: Text(256),
  user: Text(128).nullable(),
  uid: z.number().int().nonnegative().nullable(),
  pid: z.number().int().positive(),
  cwd: Text(1_024).nullable(),
  terminal: z.boolean(),
  /** The client address of the SSH connection the request came over, or `null` without one. */
  sshClient: Text(128).nullable(),
});
export type AppsControlOrigin = z.infer<typeof AppsControlOriginSchema>;

/**
 * One line of the node's application control journal. Each request is written twice under one
 * `requestId`: `requested` before anything is changed, `finished` with the outcome after. A
 * request with no `finished` line is one whose process ended before it could answer.
 */
export const AppsControlRecordSchema = z.strictObject({
  schema: z.literal(APPS_CONTROL_RECORD_SCHEMA),
  sequence: z.number().int().positive(),
  requestId: z.uuid(),
  phase: z.enum(['requested', 'finished']),
  at: UtcInstantSchema,
  action: AppsControlActionSchema,
  surface: AppsControlSurfaceSchema,
  target: AppsControlTargetSchema,
  actor: ActorSchema,
  origin: AppsControlOriginSchema,
  /** The StitchWire service that made a typed call, as the node verified it; `null` otherwise. */
  caller: Text(256).nullable().default(null),
  outcome: AppsControlOutcomeSchema.nullable(),
  detail: z.string().max(2_048).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type AppsControlRecord = z.infer<typeof AppsControlRecordSchema>;

/**
 * Forward-compatible structural envelope for `apps-control-record/v1` lines written by a newer
 * DevKit release that introduces new `phase`, `action`, `surface`, `target.kind`, `actor.kind`,
 * `outcome` tokens or additive fields. Preserves structural invariants so genuinely damaged lines
 * are still rejected as corrupt while valid newer variants are never misdiagnosed as corruption.
 */
export const AppsControlRecordForwardEnvelopeSchema = z.object({
  schema: z.literal(APPS_CONTROL_RECORD_SCHEMA),
  sequence: z.number().int().positive(),
  requestId: z.uuid(),
  phase: Text(64),
  at: UtcInstantSchema,
  action: Text(64),
  surface: Text(64),
  target: z.object({
    kind: Text(64),
    id: Text(256),
    roles: z.array(Text(128)).max(64),
    units: z.array(Text(256)).max(64),
  }),
  actor: z.object({
    kind: Text(64),
  }),
  origin: z.object({
    host: Text(256),
    pid: z.number().int().positive(),
  }),
  outcome: Text(64).nullable(),
  detail: z.string().max(2_048).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

const UnitNameSchema = z
  .string()
  .regex(
    /^(?:[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.(?:service|timer)|com\.stitchdevkit\.(?:dev|process)\.[a-z0-9][a-z0-9._-]{0,127})$/,
  )
  .refine((value) => !value.includes('..'), 'unit must not contain ".."');

/**
 * A typed request to control applications of the node (`app-control` of the runtime owner): the
 * units as `node-snapshot-read` names them, what they are, and for whom the caller acts.
 */
export const AppsControlCallSchema = z.strictObject({
  action: AppsControlActionSchema,
  kind: z.enum(['dev-stand', 'ad-hoc', 'quick-run']),
  units: z.array(UnitNameSchema).min(1).max(64),
  /** `stop` only: keep a stand's roles down after a reboot too (`devkit dev down --persist`). */
  persist: z.boolean().default(false),
  /** The person or agent the caller acts for; the journal names the caller beside it. */
  operator: ActorSchema.optional(),
});
export type AppsControlCall = z.infer<typeof AppsControlCallSchema>;

/** What a control request answered: done, refused or failed with DevKit's words, or not offered. */
export const AppsControlAnswerSchema = z.strictObject({
  status: z.enum(['ok', 'failed', 'unsupported', 'cancelled']),
  detail: z.string().max(2_048).optional(),
});
export type AppsControlAnswer = z.infer<typeof AppsControlAnswerSchema>;
