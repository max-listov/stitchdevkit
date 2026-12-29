import { z } from 'zod';

/*
 * The passport's `about` section, in a module of its own: a program that shows projects reads it without the
 * whole passport, and a browser can. It stands beside `presentation` and not inside it, because a program of
 * an earlier version refuses a presentation with a key it does not know, and would lose the face with it.
 */

export const PROJECT_DESCRIPTION_MAX = 140;
const NOT_ONE_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/u;

/** What the project is, in one line for a stranger. The repository on GitHub says the same words. */
export const ProjectDescriptionLineSchema = z
  .string()
  .min(1)
  .max(PROJECT_DESCRIPTION_MAX)
  .refine((value) => value.trim() === value, {
    error: 'must not have leading or trailing whitespace',
  })
  .refine((value) => !NOT_ONE_LINE.test(value), { error: 'must be one line of text' })
  .refine((value) => !NOT_LATIN.test(value), { error: 'must be written in English' });

/** A page anybody may open: `https`, and no account in the address. */
export const ProjectLinkSchema = z
  .url({ protocol: /^https$/, error: 'must be an https address' })
  .max(2_000)
  .refine((value) => URL.canParse(value) && new URL(value).username === '', {
    error: 'must not carry an account',
  });

/** What stays true of a project between its releases. A version, a date and a machine are measured, not declared. */
export const ProjectAboutSchema = z.strictObject({
  description: ProjectDescriptionLineSchema,
  site: ProjectLinkSchema.optional(),
  documentation: ProjectLinkSchema.optional(),
});
export type ProjectAbout = z.output<typeof ProjectAboutSchema>;
