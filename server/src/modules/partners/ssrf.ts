// SSRF guard for webhook URLs: https only, no credentials in the URL, and every address the host resolves to must
// be public. Checked when an endpoint is saved and again on every delivery, where the connection is pinned to the
// address that passed the check (no second DNS lookup an attacker could rebind between check and connect).
import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { BlockList, isIP } from 'node:net';

export type ResolvedAddress = { address: string; family: number };
/** Resolves a host name to every address (injected in tests: no real DNS). */
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, order: 'verbatim' });

export type UrlRefusal = 'NOT_HTTPS' | 'CREDENTIALS_IN_URL' | 'BAD_URL' | 'BLOCKED_ADDRESS' | 'UNRESOLVABLE';

export class UrlNotAllowed extends Error {
  constructor(readonly reason: UrlRefusal) {
    super(reason);
    this.name = 'UrlNotAllowed';
  }
}

// IPv4 ranges that are not the public internet (RFC 6890 and friends). IPv4-mapped IPv6 addresses
// (::ffff:a.b.c.d, dotted or hex) are matched against these rules too (node's BlockList does that; tested).
const BLOCKED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. the cloud metadata service 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
] as const)
  BLOCKED.addSubnet(net, bits, 'ipv4');
// Inside global unicast (2000::/3): special-purpose (Teredo, benchmarking, ORCHID), documentation, 6to4 (which
// embeds any IPv4 address).
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  BLOCKED.addSubnet(net, bits, 'ipv6');
// IPv6 is allowed only inside global unicast. Everything else is refused: ::, ::1, IPv4-mapped (::ffff:0:0/96),
// NAT64 (64:ff9b::/96), unique-local fc00::/7 (incl. AWS's metadata fd00:ec2::254), link-local fe80::/10, multicast.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');

/** True when `address` (an IP literal) must never be called. A non-IP string counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return BLOCKED.check(address, 'ipv4');
  if (v === 6) {
    // A mapped IPv4 address is judged by its IPv4 rules; it is outside 2000::/3, so refused either way.
    if (BLOCKED.check(address, 'ipv6')) return true;
    return !GLOBAL_V6.check(address, 'ipv6');
  }
  return true;
}

/** The URL's own rules (scheme, credentials); no DNS. Returns the host to resolve, brackets removed. */
export function checkUrlShape(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlNotAllowed('BAD_URL');
  }
  // The dev opt-in also allows http, for a local receiver without a certificate.
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) throw new UrlNotAllowed('NOT_HTTPS');
  if (url.username || url.password) throw new UrlNotAllowed('CREDENTIALS_IN_URL');
  if (!url.hostname) throw new UrlNotAllowed('BAD_URL');
  return url;
}

export const hostOf = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, '$1');

/** Every address the host resolves to must be public (unless the dev opt-in is on). */
export async function resolvePublic(host: string, resolve: Resolver, allowPrivate: boolean): Promise<ResolvedAddress[]> {
  if (isIP(host)) {
    if (!allowPrivate && isBlockedAddress(host)) throw new UrlNotAllowed('BLOCKED_ADDRESS');
    return [{ address: host, family: isIP(host) }];
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new UrlNotAllowed('UNRESOLVABLE');
  }
  if (addresses.length === 0) throw new UrlNotAllowed('UNRESOLVABLE');
  if (!allowPrivate && addresses.some((a) => isBlockedAddress(a.address))) throw new UrlNotAllowed('BLOCKED_ADDRESS');
  return addresses;
}

/** Save-time check: shape, then DNS. Throws UrlNotAllowed. */
export async function checkWebhookUrl(raw: string, resolve: Resolver, allowPrivate: boolean): Promise<URL> {
  const url = checkUrlShape(raw, allowPrivate);
  await resolvePublic(hostOf(url), resolve, allowPrivate);
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for http(s).request: resolves, refuses when any address is not public, and hands the socket exactly
 * the checked addresses. Node calls it with `all: true` when it tries several addresses (autoSelectFamily).
 */
export function guardedLookup(resolve: Resolver, allowPrivate: boolean) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    resolvePublic(hostname, resolve, allowPrivate).then(
      (addresses) => {
        if (options.all) callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      (err: NodeJS.ErrnoException) => callback(err, ''),
    );
  };
}
