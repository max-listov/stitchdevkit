/** `id`, where Linux and macOS both keep it. */
const ID = '/usr/bin/id';

let name: string | undefined;

/**
 * The name of the account this process runs as, from the machine's own user database.
 *
 * `userInfo().username` of Bun is the variable `USER`, and `unknown` without one: a service, a timer and a
 * session started by another program have none, and a name taken from the environment may be of somebody else.
 */
export function thisAccountName(): string {
  if (name !== undefined) return name;
  const asked = Bun.spawnSync([ID, '-un'], { stdin: 'ignore', timeout: 5_000 });
  const answer = asked.stdout.toString().trim();
  if (asked.exitCode !== 0 || answer === '')
    throw new Error(
      `account-name-unavailable: ${ID} -un ended with ${asked.exitCode}: ${asked.stderr.toString().trim() || 'it said nothing'}`,
    );
  name = answer;
  return answer;
}
