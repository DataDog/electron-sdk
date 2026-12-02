/**
 * Whether a renderer frame's origin is allowed by `allowedRendererHosts`, from the frame's origin, or its URL when the
 * origin is opaque.
 */
export function isAllowedRendererOrigin(
  origin: string | undefined,
  url: string | undefined,
  allowedRendererHosts: string[]
): boolean {
  // Require at least one piece of frame context so we can identify the sender; reject when both are
  // absent (e.g. a senderFrame with no properties, which should never happen in real Electron).
  if (origin === undefined && url === undefined) return false;
  // Wildcard: allow every renderer that has a live senderFrame, regardless of origin/scheme.
  if (allowedRendererHosts.includes('*')) return true;
  // Electron reports 'null' (the string) for non-standard custom protocols. Fall back to the frame
  // URL in that case, which is set by the main process and safe to use for host matching.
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
 * Mirrors the Browser SDK's matchesHostEntry logic so both layers enforce the same rules.
 * Supports exact match, subdomain suffix (e.g. 'example.com' matches 'sub.example.com'),
 * and single-wildcard glob patterns (e.g. 'preview-*.example.com').
 */
function matchesRendererHostEntry(host: string, entry: string): boolean {
  if (!entry.includes('*')) return host === entry || (entry.includes('.') && host.endsWith(`.${entry}`));
  const parts = entry.split('*');
  if (parts.length !== 2) return false;
  const [prefix, suffix] = parts;
  return host.length > prefix.length + suffix.length && host.startsWith(prefix) && host.endsWith(suffix);
}
