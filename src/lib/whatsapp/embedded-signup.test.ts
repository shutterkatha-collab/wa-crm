import { describe, expect, it, vi } from 'vitest'
import {
  EmbeddedSignupError,
  exchangeCodeForToken,
  parseEmbeddedSignupMessage,
  requestSmbAppDataSync,
} from './embedded-signup'

const FB = 'https://www.facebook.com'

describe('parseEmbeddedSignupMessage', () => {
  it('ignores messages from other origins', () => {
    const data = JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '1' } })
    expect(parseEmbeddedSignupMessage('https://evil.example', data)).toBeNull()
    expect(parseEmbeddedSignupMessage('https://facebook.com.evil.example', data)).toBeNull()
  })

  it('ignores unrelated and malformed messages', () => {
    expect(parseEmbeddedSignupMessage(FB, 'not json')).toBeNull()
    expect(parseEmbeddedSignupMessage(FB, JSON.stringify({ type: 'OTHER' }))).toBeNull()
  })

  it('parses a coexistence finish with only a WABA id', () => {
    const data = JSON.stringify({
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      data: { waba_id: '527620967106398' },
    })
    expect(parseEmbeddedSignupMessage(FB, data)).toEqual({
      kind: 'finish',
      wabaId: '527620967106398',
      phoneNumberId: null,
      coexistence: true,
    })
  })

  it('parses a Cloud API finish with both ids (object payload)', () => {
    expect(
      parseEmbeddedSignupMessage('https://web.facebook.com', {
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH',
        data: { waba_id: '11', phone_number_id: '22' },
      })
    ).toEqual({ kind: 'finish', wabaId: '11', phoneNumberId: '22', coexistence: false })
  })

  it('parses cancel and error', () => {
    expect(
      parseEmbeddedSignupMessage(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'PHONE_NUMBER' } })
    ).toEqual({ kind: 'cancel', step: 'PHONE_NUMBER' })
    expect(
      parseEmbeddedSignupMessage(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'boom' } })
    ).toEqual({ kind: 'error', message: 'boom' })
  })
})

describe('exchangeCodeForToken', () => {
  it('returns the access token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ access_token: 'tok' })))
    await expect(
      exchangeCodeForToken({ code: 'c', appId: 'a', appSecret: 's', fetchImpl })
    ).resolves.toBe('tok')
    const url = new URL(fetchImpl.mock.calls[0][0])
    expect(url.pathname).toMatch(/\/oauth\/access_token$/)
    expect(url.searchParams.get('code')).toBe('c')
  })

  it('throws Meta’s message on failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ error: { message: 'expired', code: 100 } }), { status: 400 }))
    await expect(
      exchangeCodeForToken({ code: 'c', appId: 'a', appSecret: 's', fetchImpl })
    ).rejects.toMatchObject({ message: 'expired', step: 'exchange_code', metaCode: 100 })
  })
})

describe('requestSmbAppDataSync', () => {
  it('posts the sync type', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ request_id: 'r1' })))
    await expect(
      requestSmbAppDataSync({ phoneNumberId: '9', accessToken: 't', syncType: 'history', fetchImpl })
    ).resolves.toBe('r1')
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toMatch(/\/9\/smb_app_data$/)
    expect(JSON.parse(init.body)).toEqual({ messaging_product: 'whatsapp', sync_type: 'history' })
  })

  it('wraps failures', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(
      requestSmbAppDataSync({ phoneNumberId: '9', accessToken: 't', syncType: 'smb_app_state_sync', fetchImpl })
    ).rejects.toBeInstanceOf(EmbeddedSignupError)
  })
})
