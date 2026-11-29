// The DNS half of custom domains: what a host's records mean for the nodes
// a service runs on, which zone the host belongs in (zone.ts: never above
// its registrable domain), and whether Cloudflare serves it. Lookups go
// through public resolvers (1.1.1.1, 8.8.8.8) so the answer matches what
// visitors see, not a split-horizon view of the panel's host. Ported from
// an earlier in-house implementation by the same authors, plus IPv6,
// CNAMEs, the records to create and the Cloudflare DNS link.

import { Resolver } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";
import { isCloudflareAddress } from "../../http/cloudflare";
import { isCatchAllHost, isWildcardHost, probeHost, wildcardBase } from "./wildcard";
import { findZone, registrableDomain, registrableMissingMessage } from "./zone";

/** An address in Cloudflare's published proxy ranges (one list, http/cloudflare.ts): a record there means the orange cloud is on. */
export function isCloudflareIp(ip: string): boolean {
  return isCloudflareAddress(ip);
}

export type DnsStatus = "ok" | "missing" | "wrongTarget" | "proxied";

/** What a set of A/AAAA answers means for a host that should point at nodeIps. */
export function classifyRecords(addresses: readonly string[], nodeIps: ReadonlySet<string>): DnsStatus {
  if (addresses.some((ip) => nodeIps.has(normalizeIp(ip)))) return "ok";
  if (addresses.length === 0) return "missing";
  if (addresses.every(isCloudflareIp)) return "proxied";
  return "wrongTarget";
}

function normalizeIp(ip: string): string {
  return ip.toLowerCase();
}

export interface DnsLookups {
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveCname(name: string): Promise<string[]>;
  resolveNs(name: string): Promise<string[]>;
}

const notFound = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ESERVFAIL", "ENONAME"]);
/** NS lookups throw a SERVFAIL: the zone walk tells "no such domain" from "its servers do not answer" (zone.ts). */
const nsNotFound = new Set([...notFound].filter((code) => code !== "ESERVFAIL"));

type ResolverLookups = Pick<Resolver, "resolve4" | "resolve6" | "resolveCname" | "resolveNs">;

function publicResolver(): ResolverLookups {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  return resolver;
}

/** Lookups through public resolvers; "no such record" answers are empty lists, real failures throw. */
export function publicDns(resolver: ResolverLookups = publicResolver()): DnsLookups {
  const quiet = async (lookup: () => Promise<string[]>, empty = notFound) => {
    try {
      return await lookup();
    } catch (error) {
      if (empty.has((error as { code?: string }).code ?? "")) return [];
      throw error;
    }
  };
  return {
    resolve4: (name) => quiet(() => resolver.resolve4(name)),
    resolve6: (name) => quiet(() => resolver.resolve6(name)),
    resolveCname: (name) => quiet(() => resolver.resolveCname(name)),
    resolveNs: (name) => quiet(() => resolver.resolveNs(name), nsNotFound),
  };
}

let lookups: DnsLookups | null = null;

/** The lookups DNS checks use; tests swap in a fake. */
export function dnsLookups(): DnsLookups {
  lookups ??= publicDns();
  return lookups;
}

export function setDnsLookups(next: DnsLookups | null): void {
  lookups = next;
}

/** Record name as typed in a DNS panel: "admin" for admin.example.com in example.com, "@" for the apex. */
export function relativeName(host: string, zone: string | null): string {
  if (!zone || host === zone) return zone ? "@" : host;
  return host.endsWith(`.${zone}`) ? host.slice(0, -(zone.length + 1)) : host;
}

/** Deep link to the zone's DNS records page; Cloudflare asks which account when there are several. */
export function cloudflareDnsUrl(zone: string): string {
  return `https://dash.cloudflare.com/?to=/:account/${encodeURIComponent(zone)}/dns/records`;
}

export interface DnsRecord {
  type: "A" | "AAAA" | "CNAME";
  name: string;
  value: string;
}

export interface DnsResult {
  status: DnsStatus | "unknown";
  message: string;
  expected: DnsRecord[];
  found: DnsRecord[];
  zone: string | null;
  /** The host's registrable domain (example.co.il for shop.example.co.il); null for a public suffix. */
  registrable: string | null;
  /** The registrable domain has no name servers and nothing answers for the host: it does not exist (yet). */
  zoneMissing: boolean;
  cloudflareManaged: boolean;
  cloudflareDnsUrl: string | null;
  /** A wildcard host's: the random name under its base that was looked up in its place (wildcard.ts probeHost). */
  probe?: string;
}

type DnsNode = { ipv4: string | null; ipv6: string | null; publicAddress?: string | null };

/** A node's addresses a record points at: the owner's public address (1:1 NAT clouds) when it is an IP, else its own. */
function addressesOf(n: DnsNode): { ipv4: string | null; ipv6: string | null } {
  const own = n.publicAddress ?? null;
  return {
    ipv4: own && isIPv4(own) ? own : n.ipv4,
    ipv6: own && isIPv6(own) ? own : n.ipv6,
  };
}

/**
 * What a domain's A and AAAA records point at: each node's IPv4, then its
 * IPv6 (the values of checkHost's expected records, without a lookup).
 * domains.list sends it so every row can name the address.
 */
export function pointsTo(nodes: readonly DnsNode[]): string[] {
  const addresses = nodes.map(addressesOf);
  return [...new Set([...addresses.map((a) => a.ipv4), ...addresses.map((a) => a.ipv6)].filter((ip): ip is string => !!ip))];
}

/**
 * Looks a host up and classifies it against the nodes it should point at.
 * A failed lookup (resolver timeout) is "unknown", never an exception. A
 * wildcard host (*.example.com) is looked up through a random name under
 * its base (probe), which only the * record answers; its records are named
 * "*" in the zone.
 */
export async function checkHost(host: string, nodes: readonly DnsNode[], dns: DnsLookups): Promise<DnsResult> {
  // The catch-all has no name of its own: whatever points at the node reaches it, so there is nothing to look up.
  if (isCatchAllHost(host)) return catchAllResult();
  const probe = isWildcardHost(host) ? probeHost(host) : null;
  const asked = probe ?? host;
  const probed = probe ? { probe } : {};
  const nodeIps = new Set(
    nodes
      .flatMap((n) => [n.ipv4, n.ipv6, addressesOf(n).ipv4, addressesOf(n).ipv6])
      .filter((ip): ip is string => !!ip)
      .map(normalizeIp),
  );
  try {
    const [v4, v6, cname, zoneInfo] = await Promise.all([
      dns.resolve4(asked),
      dns.resolve6(asked),
      dns.resolveCname(asked),
      findZone(host, dns),
    ]);
    const zone = zoneInfo.zone;
    // Without a zone, relative to the registrable domain: right once the domain exists, never to a public suffix.
    const name = relativeName(host, zone ?? zoneInfo.registrable);
    const expected: DnsRecord[] = [];
    for (const node of nodes.map(addressesOf)) {
      if (node.ipv4) expected.push({ type: "A", name, value: node.ipv4 });
      if (node.ipv6) expected.push({ type: "AAAA", name, value: node.ipv6 });
    }
    const found: DnsRecord[] = [
      ...cname.map((value) => ({ type: "CNAME" as const, name, value })),
      ...v4.map((value) => ({ type: "A" as const, name, value })),
      ...v6.map((value) => ({ type: "AAAA" as const, name, value })),
    ];
    const status = nodeIps.size === 0 ? "unknown" : classifyRecords([...v4, ...v6], nodeIps);
    // A record answering for the host proves the name exists, whatever its NS lookups said.
    const zoneMissing = zoneInfo.registrableMissing && found.length === 0;
    return {
      status,
      message:
        zoneMissing && zoneInfo.registrable
          ? registrableMissingMessage(zoneInfo.registrable)
          : probe
            ? wildcardMessage(status, host, probe, expected)
            : dnsMessage(status, host, expected),
      expected,
      found,
      zone,
      registrable: zoneInfo.registrable,
      zoneMissing,
      cloudflareManaged: zoneInfo.cloudflare,
      cloudflareDnsUrl: zoneInfo.cloudflare && zone ? cloudflareDnsUrl(zone) : null,
      ...probed,
    };
  } catch {
    return {
      status: "unknown",
      message: `The DNS lookup for ${host} failed. Try again in a moment.`,
      expected: [],
      found: [],
      zone: null,
      registrable: registrableDomain(host)?.domain ?? null,
      zoneMissing: false,
      cloudflareManaged: false,
      cloudflareDnsUrl: null,
      ...probed,
    };
  }
}

function catchAllResult(): DnsResult {
  return {
    status: "ok",
    message:
      "The catch-all has no DNS record of its own: it takes every host that reaches the service's node (an A record pointing at it, or a proxy's origin) and that no other domain on the node routes.",
    expected: [],
    found: [],
    zone: null,
    registrable: null,
    zoneMissing: false,
    cloudflareManaged: false,
    cloudflareDnsUrl: null,
  };
}

function wildcardMessage(status: DnsStatus | "unknown", host: string, probe: string, expected: DnsRecord[]): string {
  const target = expected.map((r) => r.value).join(" or ") || "the node";
  const base = wildcardBase(host);
  switch (status) {
    case "ok":
      return `${host} points at the node: every name under ${base} without a record of its own reaches it (checked with ${probe}).`;
    case "missing":
      return `No wildcard record for ${base} yet: ${probe} does not resolve. Create an A record named * pointing at ${target}.`;
    case "proxied":
      return `${host} is proxied by Cloudflare, so the panel cannot see where it points. In Cloudflare, point the * record at ${target}. Visitors get Cloudflare's certificate; the node answers Cloudflare with its default certificate, which SSL/TLS Full accepts and Full (strict) refuses unless you upload a wildcard origin certificate.`;
    case "wrongTarget":
      return `${host} points somewhere else: ${probe} resolves to another address. Change the * record to ${target}.`;
    case "unknown":
      return `The node's public address is not known yet, so ${host} cannot be checked.`;
  }
}

function dnsMessage(status: DnsStatus | "unknown", host: string, expected: DnsRecord[]): string {
  const target = expected.map((r) => r.value).join(" or ") || "the node";
  switch (status) {
    case "ok":
      return `${host} points at the node.`;
    case "missing":
      return `No A record for ${host} yet. Create one pointing at ${target}.`;
    case "proxied":
      // Let's Encrypt asks http://<host>/.well-known/acme-challenge/ on port 80. Always Use HTTPS leaves that path on http,
      // and SSL/TLS Full (strict) does not touch a plain-http request. What stops it: Cloudflare's security answering in the
      // node's place, or a Redirect Rule or Page Rule that sends every path to https, which reaches the node on 443 (nodes
      // on 0.2.13 answer the challenge there too) where Full (strict) refuses its temporary certificate.
      return `${host} is proxied by Cloudflare, so the panel cannot see where it points. In Cloudflare, point it at ${target}. Let's Encrypt checks http://${host}/.well-known/acme-challenge/, which Always Use HTTPS leaves alone: Cloudflare's security must let /.well-known/ through, and a Redirect Rule or Page Rule that sends every request to https needs SSL/TLS on Full, not Full (strict), until the certificate is issued. Turn the proxy off (DNS only) to check the record here.`;
    case "wrongTarget":
      return `${host} points somewhere else. Change its A record to ${target}.`;
    case "unknown":
      return `The node's public address is not known yet, so ${host} cannot be checked.`;
  }
}
