/**
 * The local-network permission of older VRCNext plugin hosts (0.9.x).
 *
 * Those hosts refuse a Tailscale, LAN or loopback server unless the plugin holds the optional
 * `network:local` category. Newer hosts ask about a local host in its own `network` prompt and
 * load `network:local` as a no-op, so asking for it up front would only ever be answered "no".
 * Instead every request is just sent; only when the host refuses it for `network:local` is the
 * permission requested, once, and the request retried once.
 */

import type { Permission } from '@vrcnext/plugin-api';

/** Typed as a `Permission`: newer api packages no longer list the name. */
export const LOCAL_NETWORK_PERMISSION = 'network:local' as string as Permission;

export const LOCAL_NETWORK_REFUSED =
  'VRCNext refused the local-network permission. It only asks again after VRCNext restarts, or grant it under Plugins → Staubsauger → Permissions.';

export type Request = (url: string, init: RequestInit) => Promise<Response>;

export interface LocalNetworkDeps {
  readonly request: Request;
  /** `ctx.permissions.request`; may reject. */
  readonly ask: (permission: Permission) => Promise<boolean>;
  /** Whether `network:local` is in the manifest's `optionalPermissions`. */
  readonly optional: boolean;
  readonly warn?: (message: string, error: unknown) => void;
}

/** A refusal `postBatch` reports as a failure without retrying (it matches on the name). */
class LocalNetworkRefused extends Error {
  constructor() {
    super(LOCAL_NETWORK_REFUSED);
    this.name = 'PermissionError';
  }
}

function isLocalNetworkRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === 'PermissionError'
    && (error as { permission?: unknown }).permission === LOCAL_NETWORK_PERMISSION;
}

/** The parts of the plugin context {@link hostRequest} uses. */
export interface HostRequestContext {
  readonly http: { fetch(url: string, init?: RequestInit): Promise<Response> };
  readonly permissions: { request(permission: Permission): Promise<boolean> };
  readonly logger: { warn(message: string, ...rest: unknown[]): void };
}

/**
 * The request every batch goes through: the host's own `ctx.http.fetch`, wrapped for old hosts.
 * It always wraps the host's fetch, never a previous wrapper: 0.1.2 wrapped itself, so the inner
 * call was undefined ("request is not a function") and nothing was ever sent.
 */
export function hostRequest(ctx: HostRequestContext): Request {
  return withLocalNetwork({
    request: (url, init) => ctx.http.fetch(url, init),
    ask: (permission) => ctx.permissions.request(permission),
    optional: true,
    warn: (message, error) => { ctx.logger.warn(message, error); },
  });
}

/**
 * Wraps `request` so an old host's `network:local` refusal leads to one permission prompt per
 * wrapper; make a new wrapper when the user asks to sync again.
 */
export function withLocalNetwork(deps: LocalNetworkDeps): Request {
  let state: 'unasked' | 'granted' | 'refused' = 'unasked';
  return async (url, init) => {
    try {
      return await deps.request(url, init);
    } catch (error) {
      if (!isLocalNetworkRefusal(error) || !deps.optional) throw error;
      if (state === 'refused') throw new LocalNetworkRefused();
      if (state === 'granted') throw error;
    }
    let granted = false;
    try {
      granted = await deps.ask(LOCAL_NETWORK_PERMISSION);
    } catch (error) {
      deps.warn?.('Could not ask for the local-network permission.', error);
    }
    state = granted ? 'granted' : 'refused';
    if (!granted) throw new LocalNetworkRefused();
    return deps.request(url, init);
  };
}
