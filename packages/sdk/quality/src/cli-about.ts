import { type CliCommand, describeFailure, refuse } from './cli-context.ts';
import { readPassport } from './passport.ts';
import { declaredRepositoryRole } from './passport-members.ts';
import {
  describeHint,
  descriptionHint,
  githubDescription,
  type RepositoryDescriptionSource,
} from './project-about.ts';

/**
 * `about`: whether the passport says what the project is, and whether GitHub says the same. A command of its
 * own and not a step of `check`: it asks the network, and a check gives one answer with and without it.
 */
export const aboutCommand =
  (forge: RepositoryDescriptionSource): CliCommand =>
  async (context) => {
    if (context.paths.length > 0 || context.options.size > 0)
      return refuse(context, 'about takes no arguments', 2);
    const passport = await readPassport(context.cwd);
    if (passport === null) return refuse(context, 'about: no .passport.json here', 2);
    if (passport.about === undefined) {
      const role = declaredRepositoryRole(passport);
      if (role !== 'source') {
        context.out(
          `✅ about: the source of the project describes it, and this is its ${role}`,
        );
        return 0;
      }
      context.err(`❌ about: ${describeHint(await descriptionHint(context.cwd))}`);
      return 1;
    }
    const { repositoryId } = passport.identity;
    let said: string;
    try {
      said = await forge(repositoryId);
    } catch (error) {
      return refuse(
        context,
        `about: GitHub did not say how it describes ${repositoryId}: ${describeFailure(error)}`,
        2,
      );
    }
    const { description } = passport.about;
    if (said === description) {
      context.out(`✅ about: the passport and GitHub say the same: ${description}`);
      return 0;
    }
    context.err(`❌ about: ${repositoryId} is described in two ways`);
    context.err(`   .passport.json: ${description}`);
    context.err(`   GitHub:         ${said === '' ? '(nothing)' : said}`);
    context.err(
      '   correct the passport, or give GitHub its line: gh repo edit --description',
    );
    return 1;
  };

export const runAbout = aboutCommand(githubDescription);
