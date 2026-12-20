import { z } from 'zod';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';

/** HTTP(S) URL without embedded username or password credentials. */
export const OfferUrlSchema = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === ''
  );
}, 'Expected an HTTP(S) URL without credentials');
export type OfferUrl = z.output<typeof OfferUrlSchema>;

/** Valid IANA time zone identifier accepted by `Intl.DateTimeFormat`. */
export const OfferTimeZoneSchema = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return true;
  } catch {
    // tolerates: Intl.DateTimeFormat throws RangeError on an unknown time zone name; refine returns false.
    return false;
  }
}, 'Unknown IANA time zone');
export type OfferTimeZone = z.output<typeof OfferTimeZoneSchema>;

/** Brand logo source: either a credential-free HTTP(S) URL or a local `/img/*` raster/SVG path. */
export const OfferLogoSourceSchema = z.union([
  OfferUrlSchema,
  z.string().regex(/^\/img\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:svg|png|webp)$/),
]);
export type OfferLogoSource = z.output<typeof OfferLogoSourceSchema>;

/** Declared brand entry in `base-offers`. */
export const OfferBrandSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('known'),
    name: z.string().min(1).max(160),
    logo: z.object({
      src: OfferLogoSourceSchema,
      darkSrc: OfferLogoSourceSchema.optional(),
      surface: z.enum(['none', 'dark', 'light']).default('none'),
    }),
  }),
  z.object({
    status: z.literal('unknown'),
    name: z.string().min(1).max(160),
  }),
]);
export type OfferBrand = z.output<typeof OfferBrandSchema>;

/** Price specification for one offer item. */
export const OfferPriceSchema = z.object({
  amount: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  usdEquivalent: z.number().nonnegative().optional(),
  approximate: z.boolean().default(false),
  scope: z.string().min(1).max(160),
  note: z.string().max(400).optional(),
});
export type OfferPrice = z.output<typeof OfferPriceSchema>;

/** Key-value fact row attached to an offer. */
export const OfferFactSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
});
export type OfferFact = z.output<typeof OfferFactSchema>;

/** Call-to-action link attached to an offer. */
export const OfferActionSchema = z.object({
  url: OfferUrlSchema,
  label: z.string().min(1).max(60).optional(),
  note: z.string().max(240).optional(),
});
export type OfferAction = z.output<typeof OfferActionSchema>;

/** One comparable offer card inside `base-offers`. */
export const OfferSchema = z.object({
  id: z.string().min(1).max(100),
  brand: z.string().min(1).max(100),
  title: z.string().min(1).max(160),
  subtitle: z.string().max(240).optional(),
  recommended: z.boolean().default(false),
  badge: z.string().max(80).optional(),
  verification: z.enum(['review', 'estimate']),
  price: OfferPriceSchema,
  facts: z.array(OfferFactSchema).min(1).max(8),
  note: z.string().max(600).optional(),
  action: OfferActionSchema,
});
export type Offer = z.output<typeof OfferSchema>;

/** Verified offers comparison block (`base-offers`). */
export const OffersBlockSchema = z
  .object({
    title: z.string().max(200).optional(),
    subtitle: z.string().max(400).optional(),
    checkedAt: OffsetInstantSchema,
    expiresAt: OffsetInstantSchema.optional(),
    timeZone: OfferTimeZoneSchema.default('UTC'),
    priceNote: z.string().max(600).optional(),
    brands: z.record(z.string().min(1).max(100), OfferBrandSchema),
    items: z.array(OfferSchema).min(1).max(12),
  })
  .superRefine((data, ctx) => {
    if (
      data.expiresAt !== undefined &&
      Date.parse(data.expiresAt) <= Date.parse(data.checkedAt)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'expiresAt must be later than checkedAt',
      });
    }
    const ids = new Set<string>();
    let recommended = 0;
    data.items.forEach((item, index) => {
      if (!Object.hasOwn(data.brands, item.brand)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'brand'],
          message: 'offer brand must be declared in brands',
        });
      }
      if (ids.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'id'],
          message: 'duplicate offer id',
        });
      }
      ids.add(item.id);
      if (item.recommended) recommended += 1;
      if (item.price.currency !== 'USD' && item.price.usdEquivalent === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'price', 'usdEquivalent'],
          message: 'usdEquivalent is required when currency is not USD',
        });
      }
    });
    if (recommended > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'at most one offer can be recommended',
      });
    }
  });
export type OffersBlock = z.output<typeof OffersBlockSchema>;

/** Freshness state of a `base-offers` snapshot relative to a timestamp. */
export type OfferFreshness = 'checked' | 'expired' | 'future';

/** Optional UI copy overrides for `offerActionLabel`. */
export interface OfferActionLabels {
  readonly checkPrice: string;
  readonly confirmPrice: string;
  readonly defaultAction: string;
}

const DEFAULT_OFFER_ACTION_LABELS: OfferActionLabels = {
  checkPrice: 'Check price',
  confirmPrice: 'Confirm price',
  defaultAction: 'Open',
};

/** Determine whether an offers snapshot is fresh, expired, or dated in the future relative to `now` (ms). */
export function offerFreshness(
  data: Pick<OffersBlock, 'checkedAt' | 'expiresAt'>,
  now: number,
): OfferFreshness {
  if (Date.parse(data.checkedAt) > now) return 'future';
  if (data.expiresAt !== undefined && Date.parse(data.expiresAt) <= now) return 'expired';
  return 'checked';
}

/** Resolve the button label for an offer given its snapshot freshness and verification kind. */
export function offerActionLabel(
  offer: Offer,
  freshness: OfferFreshness,
  labels: Partial<OfferActionLabels> = {},
): string {
  if (freshness !== 'checked') {
    return labels.checkPrice ?? DEFAULT_OFFER_ACTION_LABELS.checkPrice;
  }
  if (offer.verification === 'estimate') {
    return labels.confirmPrice ?? DEFAULT_OFFER_ACTION_LABELS.confirmPrice;
  }
  return (
    offer.action.label ??
    labels.defaultAction ??
    DEFAULT_OFFER_ACTION_LABELS.defaultAction
  );
}
