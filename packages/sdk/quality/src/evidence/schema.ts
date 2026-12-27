import { z } from 'zod';

/**
 * Canonical browser-safe contract for task evidence version 3 (`<docs>/evidence/<task-slug>/evidence.json`).
 *
 * Evidence folders hold files that prove task acceptance items: result captures, before/after
 * comparisons, defect reproductions, step series, interaction recordings, or command output.
 * Layout is derived from shots (`evidenceShape`) rather than declared separately.
 */

/** Directory name under `<docs>/` holding task evidence folders. */
export const EVIDENCE_DIR = 'evidence';

/** Canonical manifest file name inside each task evidence folder. */
export const EVIDENCE_MANIFEST = 'evidence.json';

/** Only supported evidence manifest schema version. */
export const EVIDENCE_VERSION = 3;

/** High-level media category of an evidence file. */
export type EvidenceMedia = 'image' | 'video' | 'text';

/** Media category, MIME content type, and maximum byte ceiling for one evidence extension. */
export interface EvidenceMediaDescriptor {
  readonly media: EvidenceMedia;
  readonly type: string;
  readonly max: number;
}

/**
 * Allowed evidence file extensions, MIME types, and repository-safe byte ceilings.
 *
 * Ceilings keep repository history bounded: raster images up to 3 MiB, GIF up to 8 MiB,
 * compressed video up to 25 MiB, and text/log/JSON command output up to 512 KiB.
 */
export const EVIDENCE_MEDIA = {
  png: { media: 'image', type: 'image/png', max: 3 * 1024 * 1024 },
  jpg: { media: 'image', type: 'image/jpeg', max: 3 * 1024 * 1024 },
  jpeg: { media: 'image', type: 'image/jpeg', max: 3 * 1024 * 1024 },
  webp: { media: 'image', type: 'image/webp', max: 3 * 1024 * 1024 },
  avif: { media: 'image', type: 'image/avif', max: 3 * 1024 * 1024 },
  gif: { media: 'image', type: 'image/gif', max: 8 * 1024 * 1024 },
  mp4: { media: 'video', type: 'video/mp4', max: 25 * 1024 * 1024 },
  webm: { media: 'video', type: 'video/webm', max: 25 * 1024 * 1024 },
  txt: { media: 'text', type: 'text/plain; charset=utf-8', max: 512 * 1024 },
  log: { media: 'text', type: 'text/plain; charset=utf-8', max: 512 * 1024 },
  json: { media: 'text', type: 'application/json; charset=utf-8', max: 512 * 1024 },
} as const satisfies Record<string, EvidenceMediaDescriptor>;

/** Supported lowercase evidence file extension. */
export type EvidenceExtension = keyof typeof EVIDENCE_MEDIA;

const EVIDENCE_EXTENSIONS = Object.keys(EVIDENCE_MEDIA);
const EVIDENCE_EXTENSION_LIST = EVIDENCE_EXTENSIONS.join(', ');
const EVIDENCE_FILE_PATTERN = new RegExp(
  `^[\\p{L}\\p{N}][\\p{L}\\p{N}._ -]*\\.(${EVIDENCE_EXTENSIONS.join('|')})$`,
  'iu',
);

const EVIDENCE_MEDIA_BY_EXT: ReadonlyMap<
  string,
  (typeof EVIDENCE_MEDIA)[EvidenceExtension]
> = new Map(Object.entries(EVIDENCE_MEDIA));

/** Media descriptor for a file name with a declared evidence extension, or `null`. */
export function evidenceMediaOf(file: string): EvidenceMediaDescriptor | null {
  const name = file.split('/').at(-1) ?? '';
  if (!name.includes('.')) return null;
  const ext = name.split('.').at(-1)?.toLowerCase() ?? '';
  return EVIDENCE_MEDIA_BY_EXT.get(ext) ?? null;
}

/**
 * Flat file name directly inside a task evidence folder: no slashes, no `..`, allowed extension,
 * and never `evidence.json` itself.
 */
export const EvidenceFileSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(EVIDENCE_FILE_PATTERN, {
    message: `file must be a flat file name in the evidence folder (${EVIDENCE_EXTENSION_LIST}) without path separators`,
  })
  .refine((file) => file.toLowerCase() !== EVIDENCE_MANIFEST, {
    message: 'evidence.json is the manifest, not a shot file',
  });
export type EvidenceFile = z.output<typeof EvidenceFileSchema>;

/** Stable lowercase identifier for an evidence round or item. */
export const EvidenceIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, {
  message: 'id must start with a lowercase ASCII letter or digit and use only [a-z0-9-]',
});
export type EvidenceId = z.output<typeof EvidenceIdSchema>;

/** Capture viewport dimensions in `<width>x<height>` form (for example `1920x1080`). */
export const EvidenceViewportSchema = z.string().regex(/^\d{2,5}x\d{2,5}$/, {
  message: 'viewport must match <width>x<height> (for example 1920x1080)',
});
export type EvidenceViewport = z.output<typeof EvidenceViewportSchema>;

/** Comparison role of a shot: `before` (baseline or reproduced defect) or `after` (result). */
export const EvidenceShotStateSchema = z.enum(['before', 'after']);
export type EvidenceShotState = z.output<typeof EvidenceShotStateSchema>;

/** Single captured evidence artifact (image, video, or text output). */
export const EvidenceShotSchema = z.strictObject({
  file: EvidenceFileSchema,
  state: EvidenceShotStateSchema.optional(),
  caption: z.string().min(1).max(200).optional(),
  viewport: EvidenceViewportSchema.optional(),
});
export type EvidenceShot = z.output<typeof EvidenceShotSchema>;

/** Source code revision metadata describing where a round was captured. */
export const EvidenceSourceSchema = z.strictObject({
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/, {
      message: 'commit must be 7-40 lowercase hexadecimal characters',
    })
    .optional(),
  version: z.string().max(100).optional(),
  branch: z.string().max(200).optional(),
});
export type EvidenceSource = z.output<typeof EvidenceSourceSchema>;

/** One evidence item proving one surface or acceptance claim through one or more shots. */
export const EvidenceItemSchema = z
  .strictObject({
    id: EvidenceIdSchema,
    name: z.string().min(1).max(300),
    note: z.string().max(1000).optional(),
    url: z.string().max(500).optional(),
    proves: z.array(z.string().trim().min(3).max(300)).max(20).optional(),
    shots: z.array(EvidenceShotSchema).min(1).max(40),
  })
  .superRefine((item, ctx) => {
    const states = new Set(item.shots.map((shot) => shot.state));
    if (states.has('after') && !states.has('before')) {
      ctx.addIssue({
        code: 'custom',
        path: ['shots'],
        message:
          '"after" shot requires a "before" shot in the same item; omit state for a standalone capture',
      });
    }
    if (states.has(undefined) && states.size > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['shots'],
        message: 'cannot mix before/after comparison shots with plain shots in one item',
      });
    }
  });
export type EvidenceItem = z.output<typeof EvidenceItemSchema>;

/** Derived presentation layout of an evidence item based on its shots. */
export type EvidenceShape = 'single' | 'series' | 'compare' | 'defect';

/** Derive whether an evidence item is a single shot, series, before/after comparison, or defect reproduction. */
export function evidenceShape(item: Pick<EvidenceItem, 'shots'>): EvidenceShape {
  const states = item.shots.map((shot) => shot.state);
  if (states.includes('before')) return states.includes('after') ? 'compare' : 'defect';
  return item.shots.length > 1 ? 'series' : 'single';
}

function assertUniqueIds<T extends { readonly id: string }>(
  entries: readonly T[],
  field: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (seen.has(entry.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [field, index, 'id'],
        message: `duplicate id: ${entry.id}`,
      });
    }
    seen.add(entry.id);
  }
}

/** One capture round; re-captures append a new round instead of overwriting earlier rounds. */
export const EvidenceRoundSchema = z
  .strictObject({
    id: EvidenceIdSchema,
    capturedAt: z.string().min(1).max(64),
    environment: z.string().max(200).optional(),
    source: EvidenceSourceSchema.optional(),
    sourceBefore: EvidenceSourceSchema.optional(),
    by: z.string().max(200).optional(),
    note: z.string().max(1000).optional(),
    items: z.array(EvidenceItemSchema).min(1).max(80),
  })
  .superRefine((round, ctx) => assertUniqueIds(round.items, 'items', ctx));
export type EvidenceRound = z.output<typeof EvidenceRoundSchema>;

/** Complete version 3 task evidence manifest stored in `<docs>/evidence/<task-slug>/evidence.json`. */
export const EvidenceManifestSchema = z
  .strictObject({
    version: z.literal(EVIDENCE_VERSION),
    task: z.string().min(1).max(512),
    rounds: z.array(EvidenceRoundSchema).min(1).max(30),
  })
  .superRefine((manifest, ctx) => assertUniqueIds(manifest.rounds, 'rounds', ctx));
export type EvidenceManifest = z.output<typeof EvidenceManifestSchema>;

/**
 * Human-readable validation problems for an arbitrary parsed evidence manifest payload.
 * Reports a version mismatch separately from field-level schema issues.
 */
export function evidenceManifestProblems(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return ['manifest: must be a JSON object with numeric "version": 3'];
  }
  const version = Reflect.get(raw, 'version');
  if (version !== EVIDENCE_VERSION) {
    return [
      `manifest version ${version === undefined ? '(missing)' : String(version)}: only version ${EVIDENCE_VERSION} is supported`,
    ];
  }
  const parsed = EvidenceManifestSchema.safeParse(raw);
  return parsed.success
    ? []
    : parsed.error.issues
        .slice(0, 8)
        .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`);
}

/** Ordered file names referenced by an evidence item. */
export function evidenceFiles(item: Pick<EvidenceItem, 'shots'>): string[] {
  return item.shots.map((shot) => shot.file);
}

/**
 * Compute `<docs>/evidence/<task-slug>` from a repository-relative backlog task path
 * (`docs/backlog/done/x.md` -> `docs/evidence/x`), or `null` when the path is not a backlog task.
 */
export function evidenceDirOf(taskRepoPath: string): string | null {
  const match = /^(?:(.*)\/)?backlog\/[^/]+\/([^/]+)\.md$/.exec(taskRepoPath);
  if (!match) return null;
  const docs = match[1] ? `${match[1]}/` : '';
  return `${docs}${EVIDENCE_DIR}/${match[2]}`;
}

/** Normalize acceptance text or a `proves` fragment for case- and whitespace-insensitive matching. */
export function evidenceMatchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whether an evidence item claims to prove the given acceptance checkbox text. */
export function evidenceProves(
  item: Pick<EvidenceItem, 'proves'>,
  checkboxText: string,
): boolean {
  const target = evidenceMatchText(checkboxText);
  return (item.proves ?? []).some((fragment) =>
    target.includes(evidenceMatchText(fragment)),
  );
}
