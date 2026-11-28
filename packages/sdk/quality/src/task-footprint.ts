import { z } from 'zod';

/** Static declaration only; realpath, ignored files and reservations belong to the executor. */
export const TaskFootprintPathSchema = z
  .string()
  .min(1)
  .max(512)
  .superRefine((value, context) => {
    const literal = value.endsWith('/**') ? value.slice(0, -3) : value;
    const segments = literal.split('/');
    const control = [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    });
    if (
      control ||
      /[\\*?[\]{}]/.test(literal) ||
      /^[a-z]:/i.test(literal) ||
      segments.some(
        (segment) =>
          segment === '' ||
          segment === '.' ||
          segment === '..' ||
          segment.toLowerCase() === '.git',
      )
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Expected a repository-relative exact path or directory/**; absolute paths, traversal, .git, control characters and other globs are forbidden',
      });
    }
  });

export const TaskFootprintSchema = z.strictObject({
  paths: z.array(TaskFootprintPathSchema).min(1).max(64),
  ignoredFiles: z.literal('exclude-git-ignored'),
});
export type TaskFootprint = z.infer<typeof TaskFootprintSchema>;
