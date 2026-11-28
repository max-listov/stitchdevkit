import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import { readPassport } from './passport.ts';
import { describeRuleLinks, inspectRuleLinks } from './rule-links.ts';

/**
 * `rule-links [root]`: every path the repository's declared rule files quote under a declared root
 * exists. A repository that declares no rule files is told so rather than passed: a check with
 * nothing to read finds nothing, and that green looks the same as a clean one.
 */
export const runRuleLinks: CliCommand = async (context) => {
  const root = resolvePath(context, context.paths[0] ?? '.');
  let declaration: Awaited<ReturnType<typeof readPassport>>;
  try {
    declaration = await readPassport(root);
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  const ruleFiles = declaration?.layout?.ruleFiles;
  if (ruleFiles === undefined)
    return refuse(
      context,
      'rule links: .passport.json declares no layout.ruleFiles ({ files, linkRoots }), so there is nothing to check',
      2,
    );
  const findings = await inspectRuleLinks({ root, declaration: ruleFiles });
  context.out(describeRuleLinks(findings));
  return findings.length === 0 ? 0 : 1;
};
