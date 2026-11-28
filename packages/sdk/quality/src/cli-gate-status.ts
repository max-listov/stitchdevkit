import { formatGateFreshness, inspectGateFreshness } from '../../src/gate-freshness.ts';
import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';

const GATE_STATUS_USAGE = 'Usage: devkit-quality gate-status [root] [--json]';
const ALLOWED_OPTIONS = new Set(['--help', '--json']);

/**
 * `gate-status [root] [--json]`: cheap local check comparing the Git working tree
 * against its out-of-Git full gate freshness receipt (`gate: fresh` vs `gate: STALE`). The
 * receipt is the checkout owner's, found by the rule every writer uses
 * (`resolveGateFreshnessStore`), so the owner and root read the one a `sudo` gate wrote.
 *
 * Exit codes:
 * - `0`: working tree matches the recorded full gate receipt (`fresh`)
 * - `1`: working tree is stale, missing a receipt, or has a corrupted receipt (`STALE`)
 * - `2`: invalid arguments, non-Git directory, undeclared state root, or I/O failure
 */
export const runGateStatus: CliCommand = async (context) => {
  if (context.options.has('--help')) {
    context.out(GATE_STATUS_USAGE);
    return 0;
  }
  const unsupported = [...context.options.keys()].filter(
    (option) => !ALLOWED_OPTIONS.has(option),
  );
  if (unsupported.length > 0) {
    return refuse(
      context,
      `gate-status does not accept ${unsupported.join(', ')}\n${GATE_STATUS_USAGE}`,
      2,
    );
  }
  const unknownFlag = context.paths.find((entry) => entry.startsWith('-'));
  if (unknownFlag !== undefined) {
    return refuse(context, `unknown option ${unknownFlag}\n${GATE_STATUS_USAGE}`, 2);
  }
  if (context.paths.length > 1) {
    return refuse(context, GATE_STATUS_USAGE, 2);
  }
  const root =
    context.paths[0] === undefined ? context.cwd : resolvePath(context, context.paths[0]);
  try {
    const result = await inspectGateFreshness({
      root,
      environment: context.environment ?? null,
    });
    if (context.options.has('--json')) {
      context.out(JSON.stringify(result, null, 2));
    } else {
      context.out(formatGateFreshness(result));
    }
    return result.status === 'fresh' ? 0 : 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
