import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

const NON_PUBLIC_V4 = new BlockList();
// Separate lists: a list holding ::ffff:0:0/96 also matches every plain IPv4 address.
const NON_PUBLIC_V6 = new BlockList();
const V4: Array<[string, number]> = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]];
// ::/96 covers unspecified, loopback and IPv4-compatible forms; NAT64 is refused whole since it wraps an IPv4 address.
const V6: Array<[string, number]> = [['::', 96], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]];
for (const [a, p] of V4) NON_PUBLIC_V4.addSubnet(a, p, 'ipv4');
for (const [a, p] of V6) NON_PUBLIC_V6.addSubnet(a, p, 'ipv6');

// An IPv4-mapped address is judged by the IPv4 address it wraps.
function mappedV4(address: string): string | undefined {
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(new URL(`http://[${address}]`).hostname.slice(1, -1));
  if (!m) return undefined;
  const [hi, lo] = [parseInt(m[1]!, 16), parseInt(m[2]!, 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True only when `address` is a valid globally routable unicast IPv4 or IPv6 literal. */
export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 4) return !NON_PUBLIC_V4.check(address, 'ipv4');
  const v4 = mappedV4(address);
  return v4 ? isPublicAddress(v4) : !NON_PUBLIC_V6.check(address, 'ipv6');
};

// Validates at connect time, on the addresses the socket will use, so a name that re-resolves cannot rebind to a private host.
export const publicLookup = (isPublic: (ip: string) => boolean = isPublicAddress) =>
  (host: string, options: { all?: boolean; family?: number }, cb: (...args: unknown[]) => void) => {
    dnsLookup(host, { ...options, all: true }, (err, addrs: LookupAddress[]) => {
      if (err) return cb(err);
      const bad = addrs.find((a) => !isPublic(a.address));
      if (bad) return cb(new Error(`${host} resolves to a non-public address (${bad.address})`));
      return options.all ? cb(null, addrs) : cb(null, addrs[0]!.address, addrs[0]!.family);
    });
  };
