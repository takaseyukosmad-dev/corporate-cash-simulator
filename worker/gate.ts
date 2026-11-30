// ログインの入口（Cloudflare Worker）の中身。入口は worker/index.ts。ツール本体のファイルを配る前に、ログイン済みかを確かめる
// 設計：sales-tool-portal/docs/existing-tools-login.md（方式A）
//
// - LOGIN_REQUIRED が "true" のときだけ働く。それ以外は今まで通り、誰でも使える（すぐ戻すためのスイッチ）
// - ログイン画面（/login/）でブラウザが Firebase Auth SDK でログインし、IDトークンを /api/session に送る
// - Worker が共通API（MEMBER_CHECK_URL）で利用可否を確かめ、利用可なら署名付き Cookie（15分）を発行する
// - Cookie が無い・期限切れ・改ざんされた人には、ツール本体を渡さずログイン画面へ案内する
// - 入力内容・計算結果はここを通らない（計算・印刷・PDFはブラウザの中だけ）

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> }
  LOGIN_REQUIRED?: string
  // 利用規約・プライバシーポリシーのURL（公開してよい値なので wrangler.jsonc の vars に書く。https のみ使う）
  TERMS_URL?: string
  PRIVACY_URL?: string
  // 以下は Cloudflare の秘密（secret）に置く。Git には入れない
  SESSION_SECRET?: string
  FIREBASE_API_KEY?: string
  FIREBASE_PROJECT_ID?: string
  FIREBASE_AUTH_DOMAIN?: string
  FIREBASE_TENANT_ID?: string
  MEMBER_CHECK_URL?: string
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export const COOKIE = '__Host-fm_session'
export const SESSION_SECONDS = 15 * 60
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/

// 共通APIの reason → 画面で使う理由コード（ポータルと同じ）
const WIRE_REASONS: Record<string, string> = {
  email_unverified: 'email_not_verified',
  pending_approval: 'pending_approval',
  account_suspended: 'suspended',
}

// ログインしていなくても配るもの（ログイン画面とその部品・ロゴ）
const PUBLIC_PREFIXES = ['/login/', '/images/']
const PUBLIC_FILES = new Set(['/login', '/favicon.svg'])

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  })

/** https のURLだけを返す（それ以外・空は ''） */
export function httpsOnly(v?: string): string {
  try { const u = new URL(String(v || '')); return u.protocol === 'https:' ? u.href : '' } catch { return '' }
}
const legalOf = (env: Env) => ({ termsUrl: httpsOnly(env.TERMS_URL), privacyUrl: httpsOnly(env.PRIVACY_URL) })

function configReady(env: Env): boolean {
  return Boolean(
    env.SESSION_SECRET && env.SESSION_SECRET.length >= 32 &&
    env.FIREBASE_API_KEY && env.FIREBASE_PROJECT_ID && env.FIREBASE_TENANT_ID &&
    env.MEMBER_CHECK_URL?.startsWith('https://'),
  )
}

// ---------------- 署名付き Cookie ----------------
const enc = new TextEncoder()

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function signSession(uid: string, secret: string, now = Date.now()): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify({ uid, exp: Math.floor(now / 1000) + SESSION_SECONDS })))
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body)))
  return `${body}.${b64url(sig)}`
}

export async function verifySession(value: string | null, secret: string, now = Date.now()): Promise<string | null> {
  if (!value || value.length > 1024) return null
  const [body, sig, extra] = value.split('.')
  if (!body || !sig || extra !== undefined) return null
  const sigBytes = fromB64url(sig)
  if (!sigBytes) return null
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), sigBytes, enc.encode(body))
  if (!ok) return null
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(body) ?? new Uint8Array()))
    if (typeof data.uid !== 'string' || !UID_RE.test(data.uid)) return null
    if (typeof data.exp !== 'number' || data.exp * 1000 <= now) return null
    return data.uid
  } catch {
    return null
  }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie') || ''
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return null
}

const setCookie = (value: string) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`
const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

// ---------------- 共通APIでの確認 ----------------
type Check = { ok: true; uid: string } | { ok: false; status: number; reason: string }

export async function checkMember(idToken: string, url: string, fetchImpl: FetchLike): Promise<Check> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` }, // 本文は送らない（共通APIは本文付きを拒否する）
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    return { ok: false, status: 503, reason: 'unavailable' }
  }
  const data = (await res.json().catch(() => ({}))) as { uid?: unknown; reason?: unknown; error?: unknown }
  if (res.status === 200) {
    if (typeof data.uid === 'string' && UID_RE.test(data.uid)) return { ok: true, uid: data.uid }
    return { ok: false, status: 503, reason: 'unavailable' } // uid が無い応答は許可しない
  }
  if (res.status === 401) return { ok: false, status: 401, reason: 'invalid_token' }
  if (res.status === 403) {
    const r = typeof data.reason === 'string' ? WIRE_REASONS[data.reason] : undefined
    return { ok: false, status: 403, reason: r || 'unknown' }
  }
  // 429・5xx などは一時的な失敗。許可も不許可も決めない（トークンは記録しない）
  if (res.status !== 429 && res.status < 500) {
    console.error(`[member-access] unexpected ${res.status} ${typeof data.error === 'string' ? data.error.slice(0, 40) : ''}`)
  }
  return { ok: false, status: 503, reason: 'unavailable' }
}

// ---------------- 入口 ----------------
function isPublic(path: string): boolean {
  return PUBLIC_FILES.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p))
}

function loginRedirect(url: URL): Response {
  const next = url.pathname + url.search
  const to = next === '/' ? '/login/' : `/login/?next=${encodeURIComponent(next)}`
  return new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store' } })
}

/** ログインが必要なときに配るファイルは、共有キャッシュに残さない */
function privateCopy(res: Response): Response {
  const out = new Response(res.body, res)
  const cc = out.headers.get('Cache-Control') || ''
  // 名前に版が入ったファイル（immutable）はブラウザに長く残してよい。それ以外は毎回確かめる
  out.headers.set('Cache-Control', cc.includes('immutable') ? 'private, max-age=31536000, immutable' : 'private, no-cache')
  return out
}

export async function handle(request: Request, env: Env, fetchImpl: FetchLike = fetch): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const required = env.LOGIN_REQUIRED === 'true'

  if (path === '/api/config') {
    if (!required) return json({ loginRequired: false })
    if (!configReady(env)) return json({ loginRequired: true, error: 'not_configured' }, 503)
    return json({
      loginRequired: true,
      legal: legalOf(env),
      firebase: {
        apiKey: env.FIREBASE_API_KEY,
        authDomain: env.FIREBASE_AUTH_DOMAIN || `${env.FIREBASE_PROJECT_ID}.firebaseapp.com`,
        projectId: env.FIREBASE_PROJECT_ID,
        tenantId: env.FIREBASE_TENANT_ID,
      },
    })
  }

  if (!required) return env.ASSETS.fetch(request) // 今まで通り（誰でも使える）

  // 設定が足りないときは、ツール本体を出さずに止める（うっかり誰でも使える状態にしない）
  if (!configReady(env)) {
    if (path.startsWith('/api/')) return json({ error: 'not_configured' }, 503)
    return new Response('ただいま準備中です。しばらくしてからお試しください。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    })
  }
  const secret = env.SESSION_SECRET as string

  if (path === '/api/session') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
    const auth = request.headers.get('Authorization') || ''
    const m = /^Bearer ([A-Za-z0-9._-]{20,4096})$/.exec(auth)
    if (!m) return json({ ok: false, reason: 'invalid_token' }, 401, { 'Set-Cookie': clearCookie() })
    const r = await checkMember(m[1], env.MEMBER_CHECK_URL as string, fetchImpl)
    if (r.ok) return json({ ok: true }, 200, { 'Set-Cookie': setCookie(await signSession(r.uid, secret)) })
    if (r.status === 503) return json({ ok: false, reason: r.reason }, 503) // 一時的な失敗では Cookie を消さない
    return json({ ok: false, reason: r.reason }, r.status, { 'Set-Cookie': clearCookie() })
  }

  if (path === '/api/logout') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() })
  }

  if (path.startsWith('/api/')) return json({ error: 'not_found' }, 404)

  if (isPublic(path)) return env.ASSETS.fetch(request)

  const uid = await verifySession(readCookie(request, COOKIE), secret)
  if (uid) return privateCopy(await env.ASSETS.fetch(request))

  // 画面の読み込みならログイン画面へ。それ以外（プログラム・画像など）は渡さない
  const accept = request.headers.get('Accept') || ''
  if (request.method === 'GET' && (request.headers.get('Sec-Fetch-Mode') === 'navigate' || accept.includes('text/html'))) {
    return loginRedirect(url)
  }
  return json({ error: 'login_required' }, 401)
}
