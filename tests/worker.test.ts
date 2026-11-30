// ログインの入口（worker/gate.ts）のテスト。共通APIとファイル配信は偽物を使う
import { describe, expect, it } from 'vitest'
import { COOKIE, SESSION_SECONDS, handle, signSession, verifySession, type Env } from '../worker/gate.ts'

const SECRET = 'test-secret-0123456789-abcdefghijklmnop'
const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.test-token-member-a.signature'

function env(over: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async (req: Request) => new Response(`asset:${new URL(req.url).pathname}`, { headers: { 'Cache-Control': 'public, max-age=0, must-revalidate' } }) },
    LOGIN_REQUIRED: 'true',
    SESSION_SECRET: SECRET,
    FIREBASE_API_KEY: 'test-api-key',
    FIREBASE_PROJECT_ID: 'test-project',
    FIREBASE_TENANT_ID: 'test-tenant',
    MEMBER_CHECK_URL: 'https://member.test/check',
    ...over,
  }
}

/** 共通APIの偽物：呼ばれた内容を記録し、決めた応答を返す */
function memberApi(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = []
  const f = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status })
  }
  return Object.assign(f, { calls })
}

const page = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://tool.test${path}`, { headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', ...headers } })
const session = (headers: Record<string, string> = {}) =>
  new Request('https://tool.test/api/session', { method: 'POST', headers })

describe('LOGIN_REQUIRED が true でないとき（今まで通り）', () => {
  it('ログインなしでツール本体を返す', async () => {
    for (const v of [undefined, 'false', 'TRUE', '']) {
      const res = await handle(page('/'), env({ LOGIN_REQUIRED: v }))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('asset:/')
    }
  })
  it('/api/config は loginRequired: false だけを返す（接続設定は出さない）', async () => {
    const res = await handle(page('/api/config'), env({ LOGIN_REQUIRED: 'false' }))
    expect(await res.json()).toEqual({ loginRequired: false })
  })
})

describe('ログインが必要なとき', () => {
  it('Cookie が無ければ、画面の読み込みはログイン画面へ（戻り先つき）', async () => {
    const res = await handle(page('/?x=1'), env())
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/login/?next=%2F%3Fx%3D1')
    const top = await handle(page('/'), env())
    expect(top.headers.get('Location')).toBe('/login/')
  })
  it('Cookie が無ければ、プログラムや画像も渡さない', async () => {
    const res = await handle(new Request('https://tool.test/assets/index-abc.js', { headers: { Accept: '*/*' } }), env())
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('asset:')
  })
  it('ログイン画面とロゴは、ログインなしで配る', async () => {
    for (const p of ['/login/', '/login/login.js', '/login/login.css', '/images/fantree-marketing-logo-white.png', '/favicon.svg']) {
      expect(await (await handle(page(p), env())).text()).toBe(`asset:${p}`)
    }
  })
  it('/api/config は Firebase の接続設定を返す（Cookie の秘密・共通APIの住所は出さない）', async () => {
    const res = await handle(page('/api/config'), env())
    const data = await res.json()
    expect(data).toEqual({
      loginRequired: true,
      legal: { termsUrl: '', privacyUrl: '' },
      firebase: { apiKey: 'test-api-key', authDomain: 'test-project.firebaseapp.com', projectId: 'test-project', tenantId: 'test-tenant' },
    })
    expect(JSON.stringify(data)).not.toContain(SECRET)
    expect(JSON.stringify(data)).not.toContain('member.test')
  })
  it('規約のURLは https だけ画面に渡す（それ以外・空は渡さない）', async () => {
    const res = await handle(page('/api/config'), env({ TERMS_URL: 'https://example.test/terms', PRIVACY_URL: 'javascript:alert(1)' }))
    expect((await res.json()).legal).toEqual({ termsUrl: 'https://example.test/terms', privacyUrl: '' })
  })
  it('設定が足りないときは、ツール本体を出さずに止める', async () => {
    for (const over of [{ SESSION_SECRET: undefined }, { SESSION_SECRET: 'short' }, { MEMBER_CHECK_URL: 'http://member.test/check' }, { FIREBASE_API_KEY: '' }]) {
      const res = await handle(page('/'), env(over))
      expect(res.status).toBe(503)
      expect(await res.text()).not.toContain('asset:')
    }
  })
})

describe('/api/session（共通APIで確認して Cookie を発行）', () => {
  it('利用可なら Cookie を発行し、その Cookie でツール本体が開ける', async () => {
    const api = memberApi(200, { uid: 'uid_a' })
    const res = await handle(session({ Authorization: `Bearer ${TOKEN}` }), env(), api)
    expect(res.status).toBe(200)
    // 共通APIへは POST・本文なし・IDトークンだけ
    expect(api.calls).toHaveLength(1)
    expect(api.calls[0].url).toBe('https://member.test/check')
    expect(api.calls[0].init.method).toBe('POST')
    expect(api.calls[0].init.body).toBeUndefined()
    expect((api.calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)

    const cookie = res.headers.get('Set-Cookie') || ''
    expect(cookie).toMatch(new RegExp(`^${COOKIE}=[^;]+; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax$`))
    const value = cookie.split(';')[0]
    const tool = await handle(page('/', { Cookie: value }), env())
    expect(tool.status).toBe(200)
    expect(await tool.text()).toBe('asset:/')
    expect(tool.headers.get('Cache-Control')).toBe('private, no-cache')
  })

  it.each([
    ['email_unverified', 'email_not_verified'],
    ['pending_approval', 'pending_approval'],
    ['account_suspended', 'suspended'],
    [undefined, 'unknown'],
    ['something_new', 'unknown'],
  ])('403（reason=%s）は利用不可（%s）で Cookie を消す', async (wire, reason) => {
    const res = await handle(session({ Authorization: `Bearer ${TOKEN}` }), env(), memberApi(403, { error: 'access_denied', reason: wire }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, reason })
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('401（トークン期限切れ・無効）は Cookie を消す', async () => {
    const res = await handle(session({ Authorization: `Bearer ${TOKEN}` }), env(), memberApi(401, { error: 'invalid_identity' }))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, reason: 'invalid_token' })
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('429・503・通信失敗・uid の無い 200 は一時的な失敗（許可しない・Cookie も消さない）', async () => {
    const down = Object.assign(async () => { throw new Error('network') }, {})
    for (const api of [memberApi(429, { error: 'rate_limited' }), memberApi(503, {}), memberApi(200, {}), memberApi(200, { uid: '../x' }), down]) {
      const res = await handle(session({ Authorization: `Bearer ${TOKEN}` }), env(), api)
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ ok: false, reason: 'unavailable' })
      expect(res.headers.get('Set-Cookie')).toBeNull()
    }
  })

  it('トークンが無い・形が不正なら共通APIを呼ばずに 401', async () => {
    const api = memberApi(200, { uid: 'uid_a' })
    for (const h of [{}, { Authorization: 'Basic abc' }, { Authorization: 'Bearer short' }, { Authorization: 'Bearer has space in token xxxxxxxx' }]) {
      const res = await handle(session(h), env(), api)
      expect(res.status).toBe(401)
    }
    expect(api.calls).toHaveLength(0)
  })

  it('GET では受け付けない', async () => {
    const res = await handle(new Request('https://tool.test/api/session'), env(), memberApi(200, { uid: 'uid_a' }))
    expect(res.status).toBe(405)
  })
})

describe('Cookie の検証', () => {
  it('改ざん・別の秘密で署名・期限切れ・形の不正は通さない', async () => {
    const good = await signSession('uid_a', SECRET)
    expect(await verifySession(good, SECRET)).toBe('uid_a')

    const [body, sig] = good.split('.')
    const forgedBody = btoa(JSON.stringify({ uid: 'uid_b', exp: 9999999999 })).replace(/=+$/, '')
    expect(await verifySession(`${forgedBody}.${sig}`, SECRET)).toBeNull()
    expect(await verifySession(`${body}.${sig.slice(0, -2)}AA`, SECRET)).toBeNull()
    expect(await verifySession(await signSession('uid_a', 'another-secret-0123456789-abcdefghij'), SECRET)).toBeNull()
    const old = await signSession('uid_a', SECRET, Date.now() - (SESSION_SECONDS + 1) * 1000)
    expect(await verifySession(old, SECRET)).toBeNull()
    for (const bad of [null, '', 'abc', 'a.b.c', `${body}.`, '.sig']) expect(await verifySession(bad, SECRET)).toBeNull()
  })

  it('期限切れの Cookie ではツール本体を渡さない', async () => {
    const old = await signSession('uid_a', SECRET, Date.now() - (SESSION_SECONDS + 1) * 1000)
    const res = await handle(page('/', { Cookie: `${COOKIE}=${old}` }), env())
    expect(res.status).toBe(302)
  })
})

describe('ログアウト', () => {
  it('POST で Cookie を消す', async () => {
    const res = await handle(new Request('https://tool.test/api/logout', { method: 'POST' }), env())
    expect(res.status).toBe(200)
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })
})
