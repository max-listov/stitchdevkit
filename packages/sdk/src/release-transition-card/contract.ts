import { z } from 'zod';
import { ReleaseTransitionSchema } from '../release-transition.ts';
import { UtcInstantSchema } from '../wire-primitives.ts';
import { ReleaseCardWordsSchema } from './words.ts';

export const ReleaseCardComponentSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1).max(128),
  icon: z.string().max(16).optional(),
});
export type ReleaseCardComponent = z.infer<typeof ReleaseCardComponentSchema>;

function acceptsDateFormat(locale: string, timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat(locale, { timeZone });
    return true;
  } catch {
    // tolerates: the RangeError Intl throws for an unknown locale tag or time zone; the schema reports it on its field.
    return false;
  }
}

/**
 * What a project declares once about its card: its public names and the components a reader
 * knows. The card speaks English; `words` replaces single phrases, or all of them for a project
 * that speaks another language, and `dateLocale` then names how that language writes a date.
 */
export const ReleaseCardPresentationSchema = z
  .strictObject({
    project: z.string().min(1).max(128),
    environment: z.string().min(1).max(128),
    timeZone: z.string().min(1),
    components: z.array(ReleaseCardComponentSchema).min(1),
    words: ReleaseCardWordsSchema.partial().optional(),
    dateLocale: z.string().min(2).max(35).optional(),
  })
  .superRefine((value, context) => {
    if (
      new Set(value.components.map((component) => component.id)).size !==
      value.components.length
    )
      context.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'component ids must be unique',
      });
    if (!acceptsDateFormat('en-GB', value.timeZone))
      context.addIssue({
        code: 'custom',
        path: ['timeZone'],
        message: 'timeZone must be an IANA time zone',
      });
    if (value.dateLocale !== undefined && !acceptsDateFormat(value.dateLocale, 'UTC'))
      context.addIssue({
        code: 'custom',
        path: ['dateLocale'],
        message: 'dateLocale must be a BCP 47 language tag',
      });
  });
export type ReleaseCardPresentation = z.infer<typeof ReleaseCardPresentationSchema>;

/** A failed release, not a process restart or a measured service outage. */
export const ReleaseIncidentSchema = z.strictObject({
  invocationId: z.string().min(1),
  at: UtcInstantSchema,
});
export type ReleaseIncident = z.infer<typeof ReleaseIncidentSchema>;

/** What the run was, in the reader's terms; `recovered` is a verified run that closes an incident. */
export const ReleaseCardKindSchema = z.enum([
  'released',
  'rolled-back',
  'recovered',
  'failed',
  'rejected',
  'no-op',
]);
export type ReleaseCardKind = z.infer<typeof ReleaseCardKindSchema>;

export const ReleaseCardToneSchema = z.enum(['success', 'failure', 'neutral']);
export type ReleaseCardTone = z.infer<typeof ReleaseCardToneSchema>;

export const ReleaseCardLineKindSchema = z.enum([
  'project',
  'environment',
  'rollback',
  'impact',
  'product',
  'component',
  'stage',
  'rolled-back',
  'summary',
  'availability',
  'time',
]);
export type ReleaseCardLineKind = z.infer<typeof ReleaseCardLineKindSchema>;

/**
 * One line of the card as plain text: no markup and no channel. A formatter writes `icon`,
 * then `label:` when there is one, then `text`; `strong` marks the line a reader looks for first.
 */
export const ReleaseCardLineSchema = z.strictObject({
  kind: ReleaseCardLineKindSchema,
  icon: z.string().max(16),
  label: z.string().min(1).nullable(),
  text: z.string().min(1),
  strong: z.boolean(),
  /** Present on a `component` line: the declared component it speaks of. */
  componentId: z.string().min(1).optional(),
});
export type ReleaseCardLine = z.infer<typeof ReleaseCardLineSchema>;

/**
 * A terminal release told as data. The facts travel beside the words, so a project that wants
 * another title, another line or its own text reads `transition` and edits the card with ordinary
 * code; `worthAnnouncing` is the default answer to "is this news", never a withheld card.
 */
export const ReleaseCardSchema = z.strictObject({
  kind: ReleaseCardKindSchema,
  tone: ReleaseCardToneSchema,
  worthAnnouncing: z.boolean(),
  icon: z.string().max(16),
  title: z.string().min(1),
  lines: z.array(ReleaseCardLineSchema),
  transition: ReleaseTransitionSchema,
});
export type ReleaseCard = z.infer<typeof ReleaseCardSchema>;

export const ReleaseCardTelegramMessageSchema = z.strictObject({
  text: z.string().min(1),
  parseMode: z.literal('HTML'),
});
export type ReleaseCardTelegramMessage = z.infer<typeof ReleaseCardTelegramMessageSchema>;
