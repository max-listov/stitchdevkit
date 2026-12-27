import { CodedError } from '../../../src/coded-error.ts';

/** Where one listening role of an application is reached. */
export interface RoleAddress {
  /** By a process of the same machine. */
  readonly local: string;
  /** By a browser; absent when the role has no address of its own there. */
  readonly public?: string;
}

const roleName = (roleId: string) =>
  roleId
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/g, '_')
    .replace(/^(?=\d)/, '_');

/** Every name a role may be told an address under in an application of these roles. */
export function roleAddressNames(roleIds: readonly string[]): string[] {
  return [
    'PUBLIC_URL',
    ...roleIds.flatMap((id) => [`${roleName(id)}_URL`, `${roleName(id)}_PUBLIC_URL`]),
  ];
}

/**
 * What a role is told of the addresses of its application: its own as `PUBLIC_URL`, and `<ROLE>_URL`
 * and `<ROLE>_PUBLIC_URL` of every role that listens, itself included. An API has to know the page
 * that calls it as much as the page has to know the API, so nobody declares who asks whom.
 *
 * Every address is an origin: no path and no slash at the end.
 */
export function roleAddressEnvironment(
  roleId: string,
  addresses: Readonly<Record<string, RoleAddress>>,
): Record<string, string> {
  const environment: Record<string, string> = {};
  const owners = new Map<string, string>();
  const tell = (name: string, value: string | undefined, owner: string) => {
    const other = owners.get(name);
    if (other !== undefined)
      throw new CodedError(
        'role-address-name-taken',
        `role-address-name-taken: ${other} and ${owner} would both be told as ${name}; rename one of the roles`,
      );
    owners.set(name, owner);
    if (value !== undefined) environment[name] = value;
  };
  tell('PUBLIC_URL', addresses[roleId]?.public, 'the address of the role itself');
  for (const [id, address] of Object.entries(addresses)) {
    tell(`${roleName(id)}_URL`, address.local, `role "${id}"`);
    tell(`${roleName(id)}_PUBLIC_URL`, address.public, `role "${id}"`);
  }
  return environment;
}
