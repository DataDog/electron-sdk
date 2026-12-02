/**
 * Whether `allowedRendererHosts` allows a renderer frame, judged by its origin, or by its URL when the origin is
 * opaque.
 */
export function isAllowedRendererOrigin(
  origin: string | undefined,
  url: string | undefined,
  allowedRendererHosts: string[]
): boolean {
  // A frame without context is rejected. Both are absent only for a senderFrame without properties, which real
  // Electron never sends.
  if (origin === undefined && url === undefined) return false;
  // Wildcard: allow every frame, whatever its scheme.
  if (allowedRendererHosts.includes('*')) return true;
  // The origin of a non-standard custom protocol is the string 'null': its URL still carries the host.
  const resolved = resolveOrigin(origin, url);
  if (!resolved) return false;
  // file:// origin has no hostname; normalize to '' to match the stored value
  if (resolved === 'file://') return allowedRendererHosts.includes('');
  try {
    const hostname = new URL(resolved).hostname;
    return allowedRendererHosts.some((entry) => entry !== '' && matchesRendererHostEntry(hostname, entry));
  } catch {
    return false;
  }
}

function resolveOrigin(origin: string | undefined, url: string | undefined): string | undefined {
  if (origin && origin !== 'null') return origin;
  if (!url) return undefined;
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'file:') return 'file://';
    if (hostname) return `${protocol}//${hostname}`;
  } catch {
    /* empty */
  }
  return undefined;
}

/**
 * Like the Browser SDK's matchesHostEntry, except that an entry without a dot matches only itself, so that an entry
 * like 'com' doesn't allow every .com host. Supports exact match, subdomain suffix (e.g. 'example.com' matches
 * 'sub.example.com'), and single-wildcard glob patterns (e.g. 'preview-*.example.com').
 */
function matchesRendererHostEntry(host: string, entry: string): boolean {
  if (!entry.includes('*')) return host === entry || (entry.includes('.') && host.endsWith(`.${entry}`));
  const parts = entry.split('*');
  if (parts.length !== 2) return false;
  const [prefix, suffix] = parts;
  return host.length > prefix.length + suffix.length && host.startsWith(prefix) && host.endsWith(suffix);
}
