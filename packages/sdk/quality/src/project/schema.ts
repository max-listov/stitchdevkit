import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ProjectAboutSchema } from '../passport-about-schema.ts';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  ProjectPresentationIconSchema,
  ProjectPresentationMediaTypeSchema,
  ProjectPresentationShortNameSchema,
} from '../passport-presentation-schema.ts';
import { RepositoryIdSchema } from '../repository-content-contract.ts';

/*
 * What a directory answers about the project it belongs to, as data alone: no file is read here,
 * so a client built for the browser carries the same schemas the reader's answer is made of.
 */

/** The picture of a project, named by its content; the bytes are read separately by `sha256`. */
export const ProjectPictureSchema = z.object({
  /** Of the bytes as served: the same picture has the same digest on every machine. */
  sha256: Sha256HexSchema,
  bytes: z.int().positive().max(MAX_PROJECT_PRESENTATION_ASSET_BYTES),
  mediaType: ProjectPresentationMediaTypeSchema,
});
export type ProjectPicture = z.infer<typeof ProjectPictureSchema>;

/** What a project, or a checkout in no project, looks like: the `presentation` a checkout declares. */
export const ProjectFaceSchema = z.object({
  /** An icon token such as `lucide:rocket`, for a consumer that has the set. */
  icon: ProjectPresentationIconSchema.nullable(),
  /** A label for a tight place; the project key stays the identity. */
  shortName: ProjectPresentationShortNameSchema.nullable(),
  /** `null` when no picture is declared, and when the declared one is refused. */
  asset: ProjectPictureSchema.nullable(),
});
export type ProjectFace = z.infer<typeof ProjectFaceSchema>;

/** One checkout of a project on this machine. */
export const ProjectCheckoutSchema = z.object({
  /** The root of the checkout, with links resolved. */
  dir: z.string().min(1),
  repository: RepositoryIdSchema.nullable(),
  /**
   * The role its declaration names; without one, `private-workspace` for a checkout that names the
   * source it is the working half of, and `source` for any other. A string and not the closed
   * vocabulary: a repository may declare a role newer than the program that reads it.
   */
  role: z.string().min(1).max(64),
  /** The directory asked about is in this checkout. */
  current: z.boolean(),
});
export type ProjectCheckout = z.infer<typeof ProjectCheckoutSchema>;

/** The repository a project is released from. */
export const ProjectReleaseSchema = z.object({
  repository: RepositoryIdSchema,
  /**
   * As the project declares it (`identity.policy`, or `source.policy` of the working half), not as the forge
   * answers. `null` when it does not say, and for a client's repository, whose visibility is the client's.
   */
  visibility: z.enum(['public', 'private']).nullable(),
});
export type ProjectRelease = z.infer<typeof ProjectReleaseSchema>;

/** The whole answer. Every `null` and the empty list are answers: nothing here is guessed. */
export const ProjectDescriptionSchema = z.object({
  /** The product key the repositories themselves declare. */
  project: z.string().min(1).max(200).nullable(),
  /**
   * How the product writes its own name: `identity.productName` of the first checkout to declare one,
   * in the order the face is chosen in. Absent when none does; it is never made from the key.
   */
  productName: z.string().min(1).max(200).optional(),
  /**
   * What the project is, in one line, and its pages: the `about` of the first checkout to declare one, in the
   * order the face is chosen in. Absent when none does.
   */
  about: ProjectAboutSchema.optional(),
  /** Absent when no checkout here names the repository. */
  release: ProjectReleaseSchema.optional(),
  /** The repository the directory is a checkout of; `null` for a folder that holds checkouts. */
  repository: RepositoryIdSchema.nullable(),
  /** The project's checkouts in one directory, by name; empty without a project. */
  checkouts: z.array(ProjectCheckoutSchema),
  /** May stand without a project: a checkout shows what it declares itself. */
  presentation: ProjectFaceSchema.nullable(),
});
export type ProjectDescription = z.infer<typeof ProjectDescriptionSchema>;

/** One project of a machine, or a repository no project claims (`project` is `null`). */
export const MachineProjectSchema = ProjectDescriptionSchema.extend({
  /** The checkout that stands for it: the project's source, else its first one by name. */
  dir: z.string().min(1),
});
export type MachineProject = z.infer<typeof MachineProjectSchema>;

/** The folder a machine keeps its repositories in, and every project there. */
export const MachineProjectsSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    /** The folder, with links resolved. */
    folder: z.string().min(1),
    /** `declared`: the machine names it itself. `derived`: most of the checkouts asked about lie there. */
    source: z.enum(['declared', 'derived']),
    /** Each once, by project key; the repositories of no project after them, by directory. */
    projects: z.array(MachineProjectSchema),
    /** Folders below it that could not be read, or hold too much to be a folder of repositories. */
    unread: z.array(z.string().min(1)),
  }),
  z.object({
    status: z.literal('unknown'),
    /**
     * `not-declared`: the machine does not say and nothing leads to a folder. The rest are about the
     * folder it names: the declaration is no path, nothing readable is there, or it is a home folder.
     */
    reason: z.enum([
      'not-declared',
      'declaration-invalid',
      'folder-unreadable',
      'folder-is-home',
    ]),
    /** For a person: what was read and what to do. */
    detail: z.string().min(1),
  }),
]);
export type MachineProjects = z.infer<typeof MachineProjectsSchema>;
