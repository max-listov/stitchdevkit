/*
 * Text that is read in order to be judged by a schema: a state file, a receipt, a cursor, a
 * line of a tool's output. The text may not be JSON at all, and that is an answer about the
 * content ("this is not a valid record"), not a failure of the read — so the parse is the one
 * place where a thrown error is turned into `null`.
 *
 * `null` here never means "there was nothing": every caller hands the value to a schema that
 * refuses it and reports the content as invalid, corrupt or unreadable as its own contract
 * says. A caller that must tell an empty source from a damaged one reads the source first
 * (`readTextOrNull`, `presenceOf`) and only then asks whether the text parses.
 */

/** The parsed value of `text`, or `null` when `text` is not JSON. */
export function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // tolerates: text that is not JSON; every caller's schema refuses the null, so the content is reported invalid and never read as empty.
    return null;
  }
}
