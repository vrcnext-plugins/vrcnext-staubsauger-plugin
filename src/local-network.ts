/**
 * Servers the bridge treats as non-public: a Tailscale name, a LAN name or address, loopback.
 *
 * The bridge refuses those unless the plugin holds the local-network permission, which the plugin
 * system is adding as an optional category. Its name lives here alone, so adopting the final
 * name is a one-line change.
 */

import type { Permission } from '@vrcnext/plugin-api';

/** Typed as a `Permission` ahead of the api package knowing the name. */
export const LOCAL_NETWORK_PERMISSION = 'network:local' as string as Permission;

const PRIVATE_SUFFIXES = ['.ts.net', '.local', '.lan', '.home', '.internal', '.localhost', '.home.arpa'];

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a = 0, b = 0] = parts;
  return a === 10 || a === 127 || a === 0
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

/** Whether the server URL's host is not obviously on the public internet. */
export function needsLocalNetwork(serverUrl: string): boolean {
  let host: string;
  try {
    host = new URL(serverUrl.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[')) return true; // an IPv6 literal: loopback, ULA or link-local in practice
  if (host === 'localhost' || !host.includes('.')) return true;
  return isPrivateIpv4(host) || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
