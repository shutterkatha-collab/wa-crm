/**
 * WhatsApp Embedded Signup — "connect an existing WhatsApp Business app
 * number" (Meta calls it coexistence). The number keeps working in the
 * WhatsApp Business app on the phone AND is reachable through the Cloud
 * API, so the CRM sees both sides of every chat.
 *
 * Flow:
 *   1. Browser runs FB.login with the Login-for-Business configuration
 *      and `featureType: 'whatsapp_business_app_onboarding'`.
 *   2. Meta posts a `WA_EMBEDDED_SIGNUP` window message with the WABA id
 *      (and usually the phone number id), and FB.login returns a
 *      one-time `code` (5 minute TTL).
 *   3. The server exchanges the code for a business token, saves the
 *      config (no /register — the number is already registered), and
 *      asks Meta to sync the app's contacts and chat history. Meta only
 *      allows that sync once, within 24h of onboarding.
 *
 * Docs: developers.facebook.com/docs/whatsapp/embedded-signup/custom-flows/onboarding-business-app-users
 */

const GRAPH_BASE = 'https://graph.facebook.com/v21.0'

export const COEXISTENCE_FEATURE_TYPE = 'whatsapp_business_app_onboarding'

/** Webhook fields Meta sends only for coexistence numbers. */
export const COEXISTENCE_WEBHOOK_FIELDS = [
  'smb_message_echoes',
  'history',
  'smb_app_state_sync',
] as const

export type EmbeddedSignupResult =
  | {
      kind: 'finish'
      wabaId: string
      phoneNumberId: string | null
      coexistence: boolean
    }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; message: string }

/**
 * Parse a `message` event from the Embedded Signup popup. Returns null for
 * anything that is not an Embedded Signup message from facebook.com, so
 * the caller can ignore unrelated postMessage traffic.
 */
export function parseEmbeddedSignupMessage(
  origin: string,
  raw: unknown
): EmbeddedSignupResult | null {
  let host: string
  try {
    host = new URL(origin).hostname
  } catch {
    return null
  }
  if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return null

  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!data || typeof data !== 'object') return null
  const msg = data as {
    type?: unknown
    event?: unknown
    data?: Record<string, unknown>
  }
  if (msg.type !== 'WA_EMBEDDED_SIGNUP') return null
  const payload = msg.data ?? {}
  const event = typeof msg.event === 'string' ? msg.event : ''

  if (event === 'CANCEL') {
    const step = payload.current_step
    return { kind: 'cancel', step: typeof step === 'string' ? step : null }
  }
  if (event === 'ERROR') {
    const m = payload.error_message
    return { kind: 'error', message: typeof m === 'string' ? m : 'Unknown error' }
  }
  if (event.startsWith('FINISH')) {
    const waba = asId(payload.waba_id)
    if (!waba) return { kind: 'error', message: 'Meta did not return a WhatsApp Business Account id' }
    return {
      kind: 'finish',
      wabaId: waba,
      phoneNumberId: asId(payload.phone_number_id),
      coexistence: event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
    }
  }
  return null
}

function asId(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v === 'string' && /^\d+$/.test(v)) return v
  return null
}

export class EmbeddedSignupError extends Error {
  constructor(
    message: string,
    readonly step: 'exchange_code' | 'smb_app_data',
    readonly metaCode: number | null = null
  ) {
    super(message)
    this.name = 'EmbeddedSignupError'
  }
}

async function metaErrorMessage(res: Response): Promise<{ message: string; code: number | null }> {
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: number } }
    return {
      message: body.error?.message ?? `HTTP ${res.status}`,
      code: typeof body.error?.code === 'number' ? body.error.code : null,
    }
  } catch {
    return { message: `HTTP ${res.status}`, code: null }
  }
}

/** Exchange the FB.login `code` for a business access token (server only). */
export async function exchangeCodeForToken(args: {
  code: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
}): Promise<string> {
  const f = args.fetchImpl ?? fetch
  const url = new URL(`${GRAPH_BASE}/oauth/access_token`)
  url.searchParams.set('client_id', args.appId)
  url.searchParams.set('client_secret', args.appSecret)
  url.searchParams.set('code', args.code)
  const res = await f(url.toString())
  if (!res.ok) {
    const { message, code } = await metaErrorMessage(res)
    throw new EmbeddedSignupError(message, 'exchange_code', code)
  }
  const body = (await res.json()) as { access_token?: string }
  if (!body.access_token) {
    throw new EmbeddedSignupError('Meta returned no access token', 'exchange_code')
  }
  return body.access_token
}

export type SmbSyncType = 'smb_app_state_sync' | 'history'

/**
 * Ask Meta to replay the WhatsApp Business app's contacts
 * (`smb_app_state_sync`) or chat history (`history`) as webhooks.
 * Each can only be requested once per onboarding.
 */
export async function requestSmbAppDataSync(args: {
  phoneNumberId: string
  accessToken: string
  syncType: SmbSyncType
  fetchImpl?: typeof fetch
}): Promise<string | null> {
  const f = args.fetchImpl ?? fetch
  const res = await f(`${GRAPH_BASE}/${args.phoneNumberId}/smb_app_data`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', sync_type: args.syncType }),
  })
  if (!res.ok) {
    const { message, code } = await metaErrorMessage(res)
    throw new EmbeddedSignupError(message, 'smb_app_data', code)
  }
  const body = (await res.json()) as { request_id?: string }
  return body.request_id ?? null
}
