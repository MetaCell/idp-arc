/**
 * Composition Root — src/app/container.ts
 *
 * The ONLY file allowed to import from both src/infra/ and src/core/use-cases/.
 * It creates concrete infrastructure instances and wires them into use-cases.
 *
 * Dependency graph (arrows = "depends on"):
 *
 *   App.tsx  ──►  container  ──►  use-cases  ──►  ports (interfaces)
 *                            ──►  infra      ──implements──►  ports
 *
 * Rules enforced by convention:
 *   • core/use-cases/  must NOT import from infra/
 *   • infra/           must NOT import from core/use-cases/
 *   • App.tsx          must NOT import from infra/ directly
 *   • Only container.ts crosses those layer boundaries.
 */

import { KeycloakAuthClient } from '../infra/keycloakAuthClient'
import { WorkspaceApiClient } from '../infra/workspaceApiClient'
import { PublicBucketObjectStore } from '../infra/publicBucketObjectStore'
import { EmberOAuthClient, EMBER_CALLBACK_PATH } from '../infra/emberOAuthClient'
import { EmberDandiDirectClient } from '../infra/emberDandiDirectClient'
import { EmberUploadApiClient } from '../infra/emberUploadApiClient'
import { dandiInstance } from '../core/dandiInstances'
import { SandboxApiKeyEmberAuth } from '../infra/sandboxApiKeyEmberAuth'
import type { IEmberAuth } from '../core/ports/IEmberAuth'
import type { IObjectStore } from '../core/ports/IObjectStore'
import { createEmberObjectStore } from '../core/use-cases/emberObjectStore'
import { createProtocolDandisetsUseCases, type ProtocolDandiset } from '../core/use-cases/protocolDandisets'
import { createLoadWorkspacesUseCase } from '../core/use-cases/loadWorkspaces'
import { createCreateWorkspaceUseCase } from '../core/use-cases/createWorkspace'
import { createRunProtocolUseCase } from '../core/use-cases/runProtocol'

// ─── Config ───────────────────────────────────────────────────────────────────
// All environment-specific URLs live here (or read from import.meta.env in Vite).

const OSB_DOMAIN     = import.meta.env.VITE_OSB_BASE_DOMAIN ?? 'v2dev.opensourcebrain.org'
const OSB_SCHEME     = import.meta.env.VITE_OSB_PROTOCOL ?? 'https'
const OSB_API_BASE   = import.meta.env.DEV ? '/api-proxy' : `${OSB_SCHEME}://www.${OSB_DOMAIN}`
const WORKSPACES_API = `${OSB_API_BASE}/proxy/workspaces/api`
const WORKSPACES_LIST_URL =
  `${OSB_API_BASE}/proxy/workspaces/api/workspace?page=1&per_page=24&q=&tags=`
const OSB_WEB_ORIGIN = `${OSB_SCHEME}://www.${OSB_DOMAIN}`

/** Where uploads go: EMBER-DANDI, or the public bucket at VITE_UPLOAD_BUCKET_URL. */
export type UploadBackend = 'ember' | 'bucket'
/** VITE_UPLOAD_BACKEND: `bucket`, or EMBER-DANDI for anything else, unset included. */
export const UPLOAD_BACKEND: UploadBackend = import.meta.env.VITE_UPLOAD_BACKEND === 'bucket' ? 'bucket' : 'ember'
/** The DANDI instance in use: VITE_DANDI_INSTANCE in the dev server, DEFAULT_DANDI_INSTANCE otherwise. Sets where
 *  the researcher's uploads go, and which of a protocol's MAABCD dandisets the copy goes to. */
export const DANDI_INSTANCE = dandiInstance(import.meta.env.DEV ? import.meta.env.VITE_DANDI_INSTANCE : undefined)
const { api: EMBER_API_ORIGIN, web: EMBER_WEB_ORIGIN } = DANDI_INSTANCE
/** The OSB (Keycloak) user whose key (user attribute `DANDI_API_KEY`) signs the copy into the
 *  protocol's MAABCD dandiset, on the same instance (dandi-cli's name for it). */
const MAABCD_EMBER_USERNAME = 'maabcd-consortium'
const MAABCD_DANDI_INSTANCE = DANDI_INSTANCE.name
/** Same-origin path for the browser's own EMBER calls (Vite proxy in dev, nginx deployed): EMBER's
 *  token response carries no CORS headers. */
const EMBER_FETCH_BASE = '/ember-proxy'

// ─── Infrastructure singletons ────────────────────────────────────────────────

export const authClient = new KeycloakAuthClient({
  url: import.meta.env.VITE_KEYCLOAK_URL ?? 'https://accounts.v2dev.opensourcebrain.org',
  realm: import.meta.env.VITE_KEYCLOAK_REALM ?? 'osb2dev',
  clientId: import.meta.env.VITE_KEYCLOAK_CLIENT_ID ?? 'maabcd',
})

const workspaceApi = new WorkspaceApiClient(WORKSPACES_API, WORKSPACES_LIST_URL)
// DANDI upload endpoints live in OSB's `workspaces` app (the admin key has to sit wherever
// they run) — same API base as every other workspace call.

/** Signs the researcher in to EMBER-DANDI (OAuth in a popup, a full-page redirect if it is blocked);
 *  their token stays in the browser. */
export const emberAuth: IEmberAuth = __DANDI_SANDBOX_API_KEY__
  // Dev server only: the proxy signs every call with its DANDI_SANDBOX_API_KEY (vite.config.ts).
  ? new SandboxApiKeyEmberAuth(EMBER_FETCH_BASE)
  : new EmberOAuthClient({
    authOrigin: EMBER_API_ORIGIN,
    apiBase: EMBER_FETCH_BASE,
    clientId: import.meta.env.VITE_EMBER_CLIENT_ID ?? '',
    redirectUri: `${window.location.origin}${EMBER_CALLBACK_PATH}`,
  })
export { EMBER_CALLBACK_PATH }
export { EmberPopupBlocked, EmberSignInCancelled } from '../infra/emberOAuthClient'
const emberDirect = new EmberDandiDirectClient(EMBER_FETCH_BASE)
/** The researcher's dandisets by protocol, and the workspace each runs in (dandiset metadata). */
const protocolDandisets = createProtocolDandisetsUseCases({
  emberAuth, direct: emberDirect, osbDomain: OSB_DOMAIN, workspaceUrl: (id) => getWorkspaceUrl(id),
})

/** Where uploads go before OSB imports them (UPLOAD_BACKEND): EMBER-DANDI, or the public bucket. */
export const objectStore: IObjectStore = UPLOAD_BACKEND === 'ember'
  ? createEmberObjectStore(authClient, emberAuth, emberDirect, new EmberUploadApiClient(WORKSPACES_API, MAABCD_DANDI_INSTANCE, MAABCD_EMBER_USERNAME), protocolDandisets, EMBER_API_ORIGIN, EMBER_WEB_ORIGIN)
  : new PublicBucketObjectStore(import.meta.env.VITE_UPLOAD_BUCKET_URL)

// ─── Use-cases (injected with their concrete dependencies) ────────────────────

/** Refreshes the token then returns the workspace list. */
export const loadWorkspaces = createLoadWorkspacesUseCase(authClient, workspaceApi)

/** Creates a new, empty workspace with the given name. */
export const createWorkspace = createCreateWorkspaceUseCase(authClient, workspaceApi)

/** Uploads the researcher's file, imports it and the protocol's repository into the workspace
 * through OSB, and runs the notebooks in OSB's Argo task. */
export const runProtocol = createRunProtocolUseCase(authClient, workspaceApi, objectStore)

/** The researcher's EMBER-DANDI dandisets for a protocol: what the upload dialog offers once a
 *  protocol is chosen. */
export const listProtocolDandisets = (protocolId: string): Promise<ProtocolDandiset[]> => protocolDandisets.listForProtocol(protocolId)

/** The OSB workspace recorded in the selected dandiset, read once it is selected. */
export const recordedWorkspace = (dandisetId: string, protocolId: string): Promise<number | undefined> =>
  protocolDandisets.recordedWorkspace(dandisetId, protocolId)
export type { ProtocolDandiset }

/** Publishes the researcher's dandiset as a new version, for its DOI; only when they ask for it. */
export async function publishDandiset(dandisetId: string): Promise<{ doi: string } | null> {
  const version = await protocolDandisets.publish(dandisetId)
  return version?.doi ? { doi: version.doi } : null
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** The researcher's workspaces on OSB ("My workspaces"). */
export const OSB_WORKSPACES_URL = `${OSB_WEB_ORIGIN}/`

/** The signed-in researcher's own dandisets on EMBER-DANDI's website. */
export const MY_DANDISETS_URL = `${EMBER_WEB_ORIGIN}/dandiset/my`

/**
 * Builds the public URL for a given workspace id.
 * Centralised here so no component needs to know OSB_DOMAIN.
 */
export function getWorkspaceUrl(workspaceId: number): string {
  return `${OSB_WEB_ORIGIN}/workspaces/open/${workspaceId}/jupyter`
}
