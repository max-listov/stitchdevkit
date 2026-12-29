import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../src/fs-presence.ts';
import { gh } from '../../src/vendored-release-assets.ts';
import { fieldOf } from './backlog-contract-corpus.ts';
import { ProjectDescriptionLineSchema } from './passport-about-schema.ts';

const VISION_FILE = 'docs/VISION.md';

/** What a passport without a description may take from the vision, or why it may not. */
export type DescriptionHint =
  | { readonly status: 'ready'; readonly description: string }
  | { readonly status: 'unfit'; readonly description: string; readonly problem: string }
  | { readonly status: 'absent' };

/** The description a project already wrote for itself: the header of `docs/VISION.md`. */
export async function descriptionHint(root: string): Promise<DescriptionHint> {
  const text = await orNullWhenAbsent(() =>
    readFile(path.join(root, VISION_FILE), 'utf8'),
  );
  const description = text === null ? null : fieldOf(text, 'description');
  if (description === null) return { status: 'absent' };
  const judged = ProjectDescriptionLineSchema.safeParse(description);
  return judged.success
    ? { status: 'ready', description: judged.data }
    : {
        status: 'unfit',
        description,
        problem: judged.error.issues.map(({ message }) => message).join('; '),
      };
}

/** The line a check says to a project whose passport has no description. */
export function describeHint(hint: DescriptionHint): string {
  const lead = '.passport.json has no about.description';
  switch (hint.status) {
    case 'ready':
      return `${lead}; ${VISION_FILE} offers "about": ${JSON.stringify({ description: hint.description })}`;
    case 'unfit':
      return `${lead}; the one in ${VISION_FILE} does not fit (${hint.problem}): ${JSON.stringify(hint.description)}`;
    case 'absent':
      return `${lead}, and ${VISION_FILE} has none to offer; say in one line what the project is`;
  }
}

/** Asks the forge what it says of a repository; a test passes its own. */
export type RepositoryDescriptionSource = (repository: string) => Promise<string>;

/** GitHub through the `gh` command the operator is signed in with. An empty description is an answer. */
export const githubDescription: RepositoryDescriptionSource = async (repository) =>
  z
    .object({ description: z.string().nullable() })
    .parse(JSON.parse(await gh(['repo', 'view', repository, '--json', 'description'])))
    .description ?? '';
