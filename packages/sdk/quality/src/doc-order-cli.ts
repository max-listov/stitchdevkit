import { z } from 'zod';
import { withOrderedHeader } from './document-header-order.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import { rewriteDocument } from './document-transaction.ts';

/** `devkit doc order --json`: the documents whose header was out of order. */
export const DocumentOrderReportSchema = z.strictObject({
  schema: z.literal('document-order/v1'),
  /** Whether the files were written. */
  written: z.boolean(),
  /** Put in order, or to be put. */
  moved: z.array(z.string().min(1)),
  /** Out of order, and moving their lines would change what they say: they are edited by hand. */
  byHand: z.array(z.string().min(1)),
  /** In order already, or without a header. */
  kept: z.number().int().nonnegative(),
});
export type DocumentOrderReport = z.infer<typeof DocumentOrderReportSchema>;

/**
 * Puts every header in the one order, those of closed tasks included; without `write` only says which are not.
 * Lines are moved and none is changed: neither `updated` nor a row of the journal says that somebody worked on
 * the document, and Git's index is not touched.
 */
export async function orderDocumentHeaders(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
  readonly write: boolean;
}): Promise<DocumentOrderReport> {
  const { write, ...documents } = input;
  const report: DocumentOrderReport = {
    schema: 'document-order/v1',
    written: write,
    moved: [],
    byHand: [],
    kept: 0,
  };
  for (const { absolute, file, content } of await readMarkdownTargets(documents)) {
    const ordered = withOrderedHeader(content);
    if (ordered === content) {
      report.kept += 1;
      continue;
    }
    if (ordered === null) {
      report.byHand.push(file);
      continue;
    }
    if (write)
      /* Every write puts the header in order, and reads the document anew: somebody may have edited it since. */
      await rewriteDocument({ file: absolute }, async ({ source }) => ({
        source,
        result: null,
      }));
    report.moved.push(file);
  }
  return report;
}

/** What `devkit doc order` prints, and whether a header is still out of order. */
export async function documentOrderLines(
  input: Parameters<typeof orderDocumentHeaders>[0],
  json: boolean,
): Promise<{ lines: string[]; wrong: boolean }> {
  const report = await orderDocumentHeaders(input);
  const { moved, byHand, kept, written } = report;
  const wrong = byHand.length > 0 || (!written && moved.length > 0);
  if (json)
    return {
      lines: [JSON.stringify(DocumentOrderReportSchema.parse(report), null, 2)],
      wrong,
    };
  return {
    lines: [
      ...moved.map((file) => `  ${file}`),
      `${moved.length} header(s) ${written ? 'put in order' : 'out of order'}, ${kept} as they should be`,
      ...(!written && moved.length > 0
        ? ['Nothing was written: --write puts them in order']
        : []),
      ...byHand.map(
        (file) =>
          `❌ ${file}: moving its lines would change what they say, edit it by hand`,
      ),
    ],
    wrong,
  };
}
