import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import {
  requireRole,
  toErrorResponse,
  UnauthorizedError,
  ForbiddenError,
} from '@/lib/auth/account'
import { listWabaPhoneNumbers } from '@/lib/whatsapp/meta-api'
import {
  EmbeddedSignupError,
  exchangeCodeForToken,
  requestSmbAppDataSync,
  type SmbSyncType,
} from '@/lib/whatsapp/embedded-signup'
import { POST as saveWhatsAppConfig } from '../config/route'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

/**
 * GET /api/whatsapp/embedded-signup
 *
 * Public-to-admins settings the browser needs to start FB.login. Read at
 * runtime (not NEXT_PUBLIC_*) so setting the config id needs no rebuild.
 */
export async function GET() {
  try {
    await requireRole('admin')
    const appId = process.env.META_APP_ID || null
    const configId = process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || null
    return NextResponse.json({ enabled: !!(appId && configId), appId, configId })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/whatsapp/embedded-signup
 * Body: { code, waba_id, phone_number_id?, coexistence? }
 *
 * Finishes Embedded Signup: code → business token, then the same save
 * path as the manual form (verify number, check it belongs to the WABA,
 * subscribe the WABA to the app). For a WhatsApp Business app number
 * (coexistence) it skips /register — Meta rejects it, the number is
 * already registered — and requests the one-time contacts + history sync.
 */
export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('admin')

    const appId = process.env.META_APP_ID
    const appSecret = process.env.META_APP_SECRET
    if (!appId || !appSecret) {
      return NextResponse.json(
        { error: 'META_APP_ID and META_APP_SECRET must be set on the server to use Embedded Signup.' },
        { status: 500 }
      )
    }

    const body = (await request.json().catch(() => ({}))) as {
      code?: unknown
      waba_id?: unknown
      phone_number_id?: unknown
      coexistence?: unknown
    }
    const code = typeof body.code === 'string' ? body.code : ''
    const wabaId = typeof body.waba_id === 'string' && /^\d+$/.test(body.waba_id) ? body.waba_id : ''
    let phoneNumberId =
      typeof body.phone_number_id === 'string' && /^\d+$/.test(body.phone_number_id)
        ? body.phone_number_id
        : ''
    const coexistence = body.coexistence === true

    if (!code || !wabaId) {
      return NextResponse.json(
        { error: 'Meta did not return the signup code and WhatsApp Business Account id. Run the connect flow again.' },
        { status: 400 }
      )
    }

    let accessToken: string
    try {
      accessToken = await exchangeCodeForToken({ code, appId, appSecret })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[embedded-signup] code exchange failed:', message)
      return NextResponse.json(
        { error: `Meta rejected the signup code (${message}). The code is valid for 5 minutes — run the connect flow again.`, step: 'exchange_code' },
        { status: 400 }
      )
    }

    // The coexistence finish event may carry only the WABA id. A WABA made
    // by the WhatsApp Business app holds exactly that app's number.
    if (!phoneNumberId) {
      try {
        const numbers = await listWabaPhoneNumbers({ wabaId, accessToken })
        if (numbers.length === 1) {
          phoneNumberId = numbers[0].id
        } else {
          return NextResponse.json(
            {
              error:
                numbers.length === 0
                  ? 'The WhatsApp Business Account has no phone number yet.'
                  : 'The WhatsApp Business Account has several numbers; Meta did not say which one was connected. Enter the Phone Number ID manually.',
            },
            { status: 400 }
          )
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return NextResponse.json(
          { error: `Could not read the account's phone numbers from Meta: ${message}` },
          { status: 502 }
        )
      }
    }

    // Reuse the manual save path so validation, encryption, ownership and
    // the WABA subscription stay in one place. No PIN → no /register.
    const saveResponse = await saveWhatsAppConfig(
      new Request(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone_number_id: phoneNumberId,
          waba_id: wabaId,
          access_token: accessToken,
        }),
      })
    )
    const saved = (await saveResponse.json()) as Record<string, unknown>
    if (!saveResponse.ok || saved.saved !== true) {
      return NextResponse.json(saved, { status: saveResponse.ok ? 400 : saveResponse.status })
    }

    const sync: Record<SmbSyncType, string> = {
      smb_app_state_sync: 'skipped',
      history: 'skipped',
    }

    if (coexistence) {
      // Already registered through the WhatsApp Business app.
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({ registered_at: new Date().toISOString(), last_registration_error: null })
        .eq('account_id', accountId)

      for (const syncType of ['smb_app_state_sync', 'history'] as const) {
        try {
          await requestSmbAppDataSync({ phoneNumberId, accessToken, syncType })
          sync[syncType] = 'requested'
        } catch (err) {
          const message =
            err instanceof EmbeddedSignupError || err instanceof Error ? err.message : String(err)
          console.error(`[embedded-signup] ${syncType} sync request failed:`, message)
          sync[syncType] = `failed: ${message}`
        }
      }
    }

    return NextResponse.json({
      ...saved,
      success: true,
      coexistence,
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      sync,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[embedded-signup] unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
