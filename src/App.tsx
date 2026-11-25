import { useEffect, useState } from 'react'
import { MAINTENANCE_MODE } from './maintenance.ts'
import { FundScreen } from './screens/FundScreen.tsx'
import { APP_NAME, LOGO_WHITE } from './shared/appInfo.ts'
import { logout, startSessionWatch } from './shared/session.ts'

// ログインが必要なとき（Cloudflare の設定）だけ、利用可否の定期確認とログアウトのボタンを使う
const sessionWatch = startSessionWatch().catch(() => false)

function App() {
  const [loginOn, setLoginOn] = useState(false)
  useEffect(() => {
    void sessionWatch.then(setLoginOn)
  }, [])
  return (
    <>
      <header className="app-header">
        <div className="inner">
          <img className="app-logo" src={LOGO_WHITE} alt="Fantree・Marketing" />
          <p className="app-name">{APP_NAME}</p>
          {loginOn && (
            <button type="button" className="app-logout" onClick={() => void logout()}>
              ログアウト
            </button>
          )}
        </div>
      </header>
      {MAINTENANCE_MODE ? (
        <main className="maintenance">
          <section className="card maintenance-card">
            <h1>ただいまメンテナンス中です</h1>
            <p>シミュレーターは現在メンテナンスのため、ご利用いただけません。</p>
            <p>再開までしばらくお待ちください。ご不便をおかけして申し訳ありません。</p>
          </section>
        </main>
      ) : (
        <FundScreen />
      )}
      <footer className="app-footer">
        <div className="inner">
          <img className="app-footer-logo" src={LOGO_WHITE} alt="Fantree・Marketing" />
          <p>{APP_NAME}</p>
        </div>
      </footer>
    </>
  )
}

export default App
