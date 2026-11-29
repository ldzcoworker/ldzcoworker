// =============================================================================
// URL Guard — SSRF Prevention for Future HTTP Tools
// =============================================================================
// Blocks loopback, private, link-local and cloud-metadata destinations.
// DNS resolution is injectable so tests stay hermetic.

import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

export interface UrlGuardOptions {
  /** Exact hostnames or parent domains that may be contacted. Empty = deny all. */
  allowedDomains?: string[];
  /** Escape hatch for explicit internal usage. Off by default. */
  allowPrivateNetworks?: boolean;
  /** Injected resolver (tests). Defaults to dns.lookup. */
  resolve?: (hostname: string) => Promise<{ address: string }[]>;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

const METADATA_IPS = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200']);

/**
 * True when the IP is loopback, private, link-local, CGNAT or unspecified.
 */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts as [number, number, number, number];
    if (a === 10) return true;
    if (a === 127) return true; // loopback
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe80')) return true; // link-local
    // IPv4-mapped
    const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return false;
  }

  return true; // unparseable => deny
}

/**
 * Validate a URL before any request is made. Throws SsrfError on violation.
 */
export async function assertSafeUrl(rawUrl: string, options: UrlGuardOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError('Invalid URL', 'INVALID_URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError(`Protocol '${url.protocol}' is not allowed`, 'PROTOCOL_NOT_ALLOWED');
  }

  if (url.username || url.password) {
    throw new SsrfError('URL credentials are not allowed', 'URL_CREDENTIALS');
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new SsrfError(`Host '${hostname}' is blocked`, 'BLOCKED_HOST');
  }

  // Domain allowlist (default deny when unset)
  const allowed = options.allowedDomains ?? [];
  if (allowed.length === 0) {
    throw new SsrfError('No domains are allowed for this organization', 'DOMAIN_NOT_ALLOWED');
  }
  const domainAllowed = allowed.some((entry) => {
    const domain = entry.toLowerCase().trim();
    return hostname === domain || hostname.endsWith(`.${domain}`);
  });
  if (!domainAllowed) {
    throw new SsrfError(`Domain '${hostname}' is not allowed`, 'DOMAIN_NOT_ALLOWED');
  }

  if (options.allowPrivateNetworks) return url;

  // Literal IP check
  if (net.isIP(hostname) && isPrivateAddress(hostname)) {
    throw new SsrfError('Private or loopback address is blocked', 'PRIVATE_ADDRESS');
  }

  // DNS resolution check: every resolved address must be public.
  const resolver = options.resolve ?? ((h: string) => dns.lookup(h, { all: true }));
  let addresses: { address: string }[];
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new SsrfError(`Unable to resolve '${hostname}'`, 'DNS_RESOLUTION_FAILED');
  }

  if (addresses.length === 0) {
    throw new SsrfError(`Unable to resolve '${hostname}'`, 'DNS_RESOLUTION_FAILED');
  }

  for (const { address } of addresses) {
    if (METADATA_IPS.has(address) || isPrivateAddress(address)) {
      throw new SsrfError(
        `Host resolves to a blocked address: ${address}`,
        'PRIVATE_ADDRESS'
      );
    }
  }

  return url;
}

/**
 * Validate a redirect target. Callers must re-run assertSafeUrl on every hop.
 */
export function assertSameOrAllowedHost(from: URL, to: URL, allowedDomains: string[]): void {
  const host = to.hostname.toLowerCase();
  const ok = allowedDomains.some((d) => {
    const domain = d.toLowerCase().trim();
    return host === domain || host.endsWith(`.${domain}`);
  });
  if (!ok) {
    throw new SsrfError(`Redirect to '${host}' is not allowed`, 'REDIRECT_NOT_ALLOWED');
  }
  if (from.protocol === 'https:' && to.protocol === 'http:') {
    throw new SsrfError('HTTPS to HTTP downgrade is not allowed', 'REDIRECT_DOWNGRADE');
  }
}
