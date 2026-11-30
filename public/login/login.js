// ログイン画面（ログインが必要なときだけ使う）。ポータル（営業ツールポータル）と同じアカウント・同じ文言
// 1. Firebase Auth SDK で共通ログイン基盤にログインする（ポータルと同じテナント）
// 2. IDトークンを /api/session に送り、利用可なら Cookie を受け取ってツールへ戻る
// パスワードはこの画面と Google の間だけでやり取りし、Worker には送らない

const FIREBASE_VERSION = '10.12.2'

const REASONS = {
  email_not_verified: 'メールアドレスの確認が済んでいません。届いた確認メールのリンクを開いてから「もう一度確認する」を押してください。',
  pending_approval: '事務局の承認待ちです。承認されるとご利用いただけます。',
  suspended: 'ご利用が停止されています。事務局にお問い合わせください。',
  invalid_token: 'ログインの有効期限が切れました。もう一度ログインしてください。',
  unknown: '現在ご利用いただけない状態です（メール確認・承認待ち、または利用停止中）。事務局にお問い合わせください。',
  unavailable: '会員確認のサービスに接続できません。時間をおいてお試しください。',
}

function authMessage(code = '') {
  const map = {
    'auth/invalid-credential': 'メールアドレスまたはパスワードが違います。',
    'auth/invalid-login-credentials': 'メールアドレスまたはパスワードが違います。',
    'auth/wrong-password': 'メールアドレスまたはパスワードが違います。',
    'auth/user-not-found': 'メールアドレスまたはパスワードが違います。',
    'auth/invalid-email': 'メールアドレスの形式が正しくありません。',
    'auth/email-already-in-use': 'このメールアドレスは登録済みです。チャットボットやポータルで登録済みの方は、そのままログインしてください。',
    'auth/weak-password': 'パスワードが弱すぎます。8文字以上で、英字と数字を組み合わせてください。',
    'auth/too-many-requests': '試行回数が多すぎます。しばらくしてからお試しください。',
    'auth/user-disabled': 'このアカウントは利用できません。事務局にお問い合わせください。',
    'auth/network-request-failed': '通信できませんでした。ネットワークを確認してください。',
  }
  return map[code] || 'ログイン処理でエラーが発生しました。時間をおいてお試しください。'
}

/** 戻り先は、このサイトの中のページだけ（外のサイトへは飛ばさない） */
function nextPath() {
  const n = new URLSearchParams(location.search).get('next') || '/'
  if (!n.startsWith('/') || n.startsWith('//') || n.startsWith('/\\') || n.startsWith('/login')) return '/'
  return n
}

const $ = (id) => document.getElementById(id)
const views = ['view-loading', 'view-login', 'view-signup', 'view-reset', 'view-blocked']

function show(view, message = '', kind = 'error') {
  for (const v of views) $(v).hidden = v !== view
  const box = $('message')
  box.textContent = message
  box.className = `message ${kind}`
  box.hidden = !message
}

async function busy(button, fn) {
  button.disabled = true
  try { await fn() } finally { button.disabled = false }
}

let auth = null
let A = null

async function createSession() {
  const token = await auth.currentUser.getIdToken(true)
  let res
  try {
    res = await fetch('/api/session', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  const data = await res.json().catch(() => ({}))
  return res.ok ? { ok: true } : { ok: false, reason: data.reason || 'unknown', status: res.status }
}

async function enter() {
  const r = await createSession()
  if (r.ok) { location.replace(nextPath()); return }
  if (r.status === 401) {
    await A.signOut(auth)
    show('view-login', REASONS.invalid_token)
    return
  }
  if (r.reason === 'unavailable') {
    show('view-blocked', REASONS.unavailable)
    $('resend').hidden = true
    return
  }
  $('blocked-email').textContent = auth.currentUser?.email || ''
  $('resend').hidden = r.reason !== 'email_not_verified'
  show('view-blocked', REASONS[r.reason] || REASONS.unknown)
}

/** 利用規約・プライバシーポリシーへのリンク（設定にURLがあるときだけ。新規登録では同意の一文） */
function renderLegal(legal) {
  const items = [['termsUrl', '利用規約'], ['privacyUrl', 'プライバシーポリシー']]
    .filter(([k]) => typeof legal?.[k] === 'string' && legal[k].startsWith('https://'))
  if (!items.length) return
  for (const el of document.querySelectorAll('[data-legal]')) {
    el.replaceChildren()
    const signup = el.dataset.legal === 'signup'
    if (signup) el.append('登録すると、')
    items.forEach(([k, label], i) => {
      if (i) el.append('・')
      const a = document.createElement('a')
      a.href = legal[k]; a.target = '_blank'; a.rel = 'noopener'; a.textContent = label
      el.append(a)
    })
    if (signup) el.append('に同意したものとします。')
    el.hidden = false
  }
}

async function main() {
  let cfg
  try {
    cfg = await (await fetch('/api/config', { cache: 'no-store' })).json()
  } catch {
    show('view-loading', REASONS.unavailable)
    return
  }
  if (!cfg.loginRequired) { location.replace(nextPath()); return }
  if (!cfg.firebase) { show('view-loading', 'ただいま準備中です。しばらくしてからお試しください。'); return }
  renderLegal(cfg.legal)

  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`
  const { initializeApp } = await import(`${base}/firebase-app.js`)
  A = await import(`${base}/firebase-auth.js`)
  const fb = cfg.firebase
  auth = A.getAuth(initializeApp({ apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId }))
  auth.tenantId = fb.tenantId // ポータル・チャットボットと同じテナント
  auth.languageCode = 'ja' // 確認メール・再設定メールを日本語で
  await auth.authStateReady()

  const reason = new URLSearchParams(location.search).get('reason')
  if (auth.currentUser) { await enter(); return }
  show('view-login', reason === 'logout' ? '' : (REASONS[reason] || ''), 'info')
}

// ---------------- 操作 ----------------
$('form-login').addEventListener('submit', (e) => {
  e.preventDefault()
  busy(e.submitter || $('form-login').querySelector('button'), async () => {
    try {
      await A.signInWithEmailAndPassword(auth, $('login-email').value.trim(), $('login-password').value)
    } catch (err) {
      show('view-login', authMessage(err?.code))
      return
    }
    await enter()
  })
})

$('form-signup').addEventListener('submit', (e) => {
  e.preventDefault()
  const pw = $('signup-password').value
  if (pw !== $('signup-password2').value) { show('view-signup', 'パスワード（確認）が一致しません。'); return }
  busy(e.submitter || $('form-signup').querySelector('button'), async () => {
    try {
      const cred = await A.createUserWithEmailAndPassword(auth, $('signup-email').value.trim(), pw)
      await A.sendEmailVerification(cred.user)
    } catch (err) {
      show('view-signup', authMessage(err?.code))
      return
    }
    $('blocked-email').textContent = auth.currentUser?.email || ''
    $('resend').hidden = false
    show('view-blocked', '確認メールを送りました。メールのリンクを開いてから「もう一度確認する」を押してください。その後、事務局の承認でご利用いただけます。', 'info')
  })
})

$('form-reset').addEventListener('submit', (e) => {
  e.preventDefault()
  busy(e.submitter || $('form-reset').querySelector('button'), async () => {
    try {
      await A.sendPasswordResetEmail(auth, $('reset-email').value.trim())
    } catch (err) {
      if (err?.code !== 'auth/user-not-found') { show('view-reset', authMessage(err?.code)); return } // 登録の有無は答えない
    }
    show('view-login', '登録されているアドレスであれば、パスワード再設定のメールを送りました。', 'info')
  })
})

$('recheck').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  await auth.currentUser?.reload().catch(() => {})
  await enter()
}))

$('resend').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  try {
    await A.sendEmailVerification(auth.currentUser)
    show('view-blocked', '確認メールを再送しました。', 'info')
  } catch (err) {
    show('view-blocked', authMessage(err?.code))
  }
}))

$('logout').addEventListener('click', async () => {
  await A.signOut(auth).catch(() => {})
  await fetch('/api/logout', { method: 'POST' }).catch(() => {})
  show('view-login', 'ログアウトしました。', 'info')
})

for (const el of document.querySelectorAll('[data-go]')) {
  el.addEventListener('click', (e) => { e.preventDefault(); show(el.dataset.go) })
}

main().catch(() => show('view-loading', REASONS.unavailable))
