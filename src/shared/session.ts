// ログインが必要なとき（Cloudflare の LOGIN_REQUIRED=true）だけ働く、利用可否の定期確認とログアウト
// - 5分ごとと、画面に戻ったときに /api/session を呼び直す（Cookie の期限は15分）
// - 停止された・ログインが切れた人はログイン画面へ（入力内容は保存しない）
// - 開発用サーバー（npm run dev）や LOGIN_REQUIRED=false のときは何もしない
// 入力内容・計算結果はここでは送らない。送るのはログインの IDトークンだけ

const FIREBASE_VERSION = '10.12.2'
const RECHECK_MS = 5 * 60 * 1000
const MIN_GAP_MS = 60 * 1000

type FirebaseUser = { getIdToken(force?: boolean): Promise<string> }
type FirebaseAuth = { currentUser: FirebaseUser | null; tenantId: string | null; languageCode: string | null; authStateReady(): Promise<void> }
type FirebaseAuthModule = { getAuth(app: unknown): FirebaseAuth; signOut(auth: FirebaseAuth): Promise<void> }
type Config = { loginRequired: boolean; firebase?: { apiKey: string; authDomain: string; projectId: string; tenantId: string } }

let authModule: FirebaseAuthModule | null = null
let auth: FirebaseAuth | null = null
let lastCheck = 0

function toLogin(reason?: string) {
  const next = location.pathname + location.search
  const q = new URLSearchParams()
  if (next !== '/') q.set('next', next)
  if (reason) q.set('reason', reason)
  const qs = q.toString()
  location.replace(`/login/${qs ? `?${qs}` : ''}`)
}

async function loadConfig(): Promise<Config | null> {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' })
    if (!res.headers.get('Content-Type')?.includes('application/json')) return null // 開発用サーバーなど
    return (await res.json()) as Config
  } catch {
    return null
  }
}

async function recheck(): Promise<void> {
  if (!auth) return
  lastCheck = Date.now()
  const user = auth.currentUser
  if (!user) { toLogin(); return }
  let res: Response
  try {
    res = await fetch('/api/session', { method: 'POST', headers: { Authorization: `Bearer ${await user.getIdToken()}` } })
  } catch {
    return // 通信できないときは、次の確認まで待つ
  }
  if (res.ok) return
  const data = (await res.json().catch(() => ({}))) as { reason?: string }
  if (res.status === 401 || res.status === 403) toLogin(data.reason)
  // 503（一時的な失敗）は何もしない
}

/** ログインが必要かを調べ、必要なら定期確認を始める。必要なら true */
export async function startSessionWatch(): Promise<boolean> {
  const cfg = await loadConfig()
  if (!cfg?.loginRequired || !cfg.firebase) return false
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`
  const { initializeApp } = (await import(/* @vite-ignore */ `${base}/firebase-app.js`)) as { initializeApp(o: object): unknown }
  authModule = (await import(/* @vite-ignore */ `${base}/firebase-auth.js`)) as FirebaseAuthModule
  const fb = cfg.firebase
  auth = authModule.getAuth(initializeApp({ apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId }))
  auth.tenantId = fb.tenantId
  auth.languageCode = 'ja'
  await auth.authStateReady()
  await recheck()
  setInterval(() => { void recheck() }, RECHECK_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > MIN_GAP_MS) void recheck()
  })
  return true
}

export async function logout(): Promise<void> {
  if (auth && authModule) await authModule.signOut(auth).catch(() => {})
  await fetch('/api/logout', { method: 'POST' }).catch(() => {})
  location.replace('/login/?reason=logout')
}
