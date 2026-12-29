import { createProjectReader, type ProjectPictureContent } from './reader.ts';
import type { ProjectDescription } from './schema.ts';

/** One memory for the process: every caller of a program asks about the same checkouts. */
export const projectReader = createProjectReader();

/**
 * Whose a directory is: its project, its repository, the project's checkouts beside it and the face
 * they declare, as the repositories themselves declare it in `.passport.json`.
 *
 * - A checkout belongs to its own `identity.project`; failing that, to the project of a neighbour in
 *   the same directory whose `source.repositoryId` names this repository. Neighbours that name
 *   different projects name none.
 * - A directory that is in no checkout but holds checkouts belongs to the project all of them do.
 * - The face is the one the directory's own checkout declares, else the project's source, else the
 *   first other checkout by name. A checkout in no project shows its own.
 * - `productName` and `about` are those of the first of those checkouts to declare them.
 * - `release` is the repository the project is released from, with the visibility the project declares.
 *
 * `directory` is an absolute path; one that is not there, or belongs to nothing, is answered with
 * `null` and never with a guess from a name. A resident program may ask on every pass: a call that
 * finds the files unchanged reads no content and starts no process.
 */
export function describeProject(directory: string): Promise<ProjectDescription> {
  return projectReader.describe(directory);
}

/**
 * The bytes of the picture `describeProject(directory)` named by `sha256`, or `null` when the
 * project shows another picture by now, or none.
 */
export function readProjectPicture(
  directory: string,
  sha256: string,
): Promise<ProjectPictureContent | null> {
  return projectReader.picture(directory, sha256);
}

/**
 * Drop cached project-reader TTL metadata globally or for paths overlapping `directory`, so the
 * next `describeProject` or `readProjectPicture` call re-stats immediately.
 */
export function invalidateProjectCache(directory?: string): void {
  projectReader.invalidate(directory);
}
