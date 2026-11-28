import { z } from 'zod';
import { DATE_OR_TIMESTAMP } from './document-time.ts';

/*
 * What a product offers and how it reaches the people it offers it to.
 *
 * Shape and pure derivation only, like the declaration schema this is part of:
 * a consumer validates these blocks on the Node side and renders them in a
 * browser bundle, and neither side may drag a Node module along.
 *
 * Both facts lived with the consumer. The channels were a hand-kept list of six
 * entries that had already drifted — one signed with a nickname instead of the
 * product it belongs to — and what a product sells, what it is stuck on and what
 * would move it existed only as literals in a dashboard's source, in no
 * repository at all.
 */

/** A Telegram username as the platform spells it, without the `@` a person types. */
const TelegramUsernameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{3,31}$/, {
  error:
    'is a Telegram username without «@»: a letter, then 4 to 32 letters, digits or underscores in all',
});

/**
 * One way the product writes to its audience.
 *
 * It has no name: a channel is called by its product, and a name of its own is
 * exactly where the consumer's list had drifted to a nickname.
 */
const DeclaredChannelSchema = z.strictObject({
  /** Stable within this product, so a consumer can key a campaign on it. */
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, {
      error: 'is a channel id: lowercase letters, digits and dashes',
    }),
  medium: z.enum(['telegram', 'email', 'paid']),
  /** The bot that sends, for a Telegram channel. */
  bot: TelegramUsernameSchema.optional(),
  /**
   * Whom the channel reaches. A platform writing to the owners of the projects
   * built on it reaches different people than one writing to every user, and an
   * audience counted as one is counted wrong.
   */
  writesTo: z.enum(['project-users', 'project-owners']),
  /** Whether there is anything that sends through this channel today. */
  engine: z.enum(['ready', 'missing']),
  /*
   * There is no opt-out field. The fleet's decision is that promotion reaches
   * everybody and no bot offers a way out of it, so a field asking whether one
   * exists would describe something that does not exist anywhere.
   */
});

/** Channels as a list: ids unique, a bot only where it can send. */
export const DeclaredChannelsSchema = z
  .array(DeclaredChannelSchema)
  .min(1)
  .max(32)
  .superRefine((channels, context) => {
    const seen = new Set<string>();
    for (const [index, channel] of channels.entries()) {
      if (seen.has(channel.id))
        context.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: `repeats ${channel.id}, which this declaration already names`,
        });
      seen.add(channel.id);
      if (channel.medium !== 'telegram' && channel.bot !== undefined)
        context.addIssue({
          code: 'custom',
          path: [index, 'bot'],
          message: `is a Telegram bot on a ${channel.medium} channel; only a telegram channel sends through a bot`,
        });
      if (
        channel.medium === 'telegram' &&
        channel.engine === 'ready' &&
        channel.bot === undefined
      )
        context.addIssue({
          code: 'custom',
          path: [index, 'bot'],
          message: `is missing: ${channel.id} is a telegram channel with a ready engine, and what sends there is a bot`,
        });
    }
  });

/**
 * A day, or a day with the hour and the zone — when an opinion was written.
 *
 * The same form as a rule's `since`, restated rather than imported because the
 * declaration schema imports this module.
 */
const RecordedSchema = z.string().regex(DATE_OR_TIMESTAMP, {
  error: 'is when this was written: YYYY-MM-DD or YYYY-MM-DD HH:MM +HH:MM',
});

/**
 * An opinion about the product's present state, with the date it was held.
 *
 * Dated because it ages: «stuck on payments» written in spring is not a fact in
 * autumn, and a reader that cannot see the age reads it as one.
 */
const DatedAssessmentSchema = z.strictObject({
  text: z.string().min(1).max(600),
  recorded: RecordedSchema,
});

/**
 * What the product sells, what kind of thing it is, what it is stuck on and what
 * would move it.
 *
 * `sells` and `kind` describe the product and may be read by anybody. `blocker`
 * and `lever` are an internal judgement and never travel in a public source: the
 * declaration refuses them outside a private half, which is where a public
 * product keeps them. A consumer reads both halves of a product's declaration.
 */
export const DeclaredOfferSchema = z
  .strictObject({
    sells: z.string().min(1).max(300).optional(),
    kind: z.string().min(1).max(80).optional(),
    blocker: DatedAssessmentSchema.optional(),
    lever: DatedAssessmentSchema.optional(),
  })
  .refine((offer) => Object.values(offer).some((value) => value !== undefined), {
    error:
      'declares nothing; omit it, or name at least one of sells, kind, blocker, lever',
  });

/** The fields of an offer only a private half may hold. */
export const PRIVATE_OFFER_FIELDS: readonly ('blocker' | 'lever')[] = [
  'blocker',
  'lever',
];
