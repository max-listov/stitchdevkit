import { BlockList, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';

/** Addresses nobody on the internet can open: private, shared, link-local and loopback ones. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
] as const)
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');

/**
 * The addresses a DNS record of this node may name: those nginx listens on that the internet can reach.
 * Empty on a machine behind a translated address, which it has no way to know.
 */
export function publicAddresses(
  bindAddress: string,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const bound = bindAddress.replace(/^\[|\]$/g, '');
  const family = isIPv6(bound) ? 'IPv6' : 'IPv4';
  const everywhere = bound === '0.0.0.0' || bound === '::';
  const held = everywhere
    ? Object.values(interfaces)
        .flatMap((one) => one ?? [])
        .filter((one) => !one.internal && one.family === family)
        .map((one) => one.address)
    : [bound];
  return [...new Set(held)].filter(
    (address) => !NOT_PUBLIC.check(address, family === 'IPv6' ? 'ipv6' : 'ipv4'),
  );
}
