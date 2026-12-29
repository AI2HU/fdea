import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// Separate lists: a BlockList matches IPv4 queries against IPv4-mapped IPv6
// rules, so one list holding ::ffff:0:0/96 would block every IPv4 address.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedV6.addSubnet(network, prefix, "ipv6");
}

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 0) return false;
  return family === 4
    ? !blockedV4.check(address, "ipv4")
    : !blockedV6.check(address, "ipv6");
};

/**
 * Fetch guard for the cloud server: refuses hosts that resolve to loopback,
 * private, link-local (cloud metadata) or other non-public addresses.
 */
export const publicOnly = async (url: URL): Promise<void> => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses =
    isIP(host) === 0
      ? (await lookup(host, { all: true, verbatim: true })).map(
          (entry) => entry.address,
        )
      : [host];
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new Error(`${url.hostname} does not resolve to a public address`);
  }
};
