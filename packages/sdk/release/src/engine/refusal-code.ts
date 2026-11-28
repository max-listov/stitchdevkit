/**
 * The leading code of an engine refusal (`pm2-predecessor-resources-group-unstable: …`), read from
 * the refusal as it was recorded.
 *
 * The engine words its refusals as a kebab-case code, then a colon and the
 * particulars; a message that does not start that way has no code of its own,
 * and the stop is named by its class instead.
 */
export function refusalCode(detail: string): string | null {
  return /^([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?::|$)/.exec(detail)?.[1] ?? null;
}
