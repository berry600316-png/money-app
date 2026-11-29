import { useEffect, useState } from 'react'
import { createDeveloperKey, readDeveloperKey, type DeveloperKeyRecord } from '../card/developerKeyStore'
import {
  authorizeReopen, decodeReopenRequest, encodeReopenResponse, requestIsCurrent, trustedReopenPublicKey,
  type ReopenRequest,
} from '../card/reopenAuthorization'
import { monthKeyLabel } from '../lib/months'
import { Icon } from '../ui/Icon'
import { useLayer } from '../ui/layers'
import { QrCodeImage, QrScanner } from '../ui/QrCode'

export function DeveloperAuthorizePage({ open, onBack }: { open: boolean; onBack: () => void }) {
  const [key, setKey] = useState<DeveloperKeyRecord | null>(null)
  const [loading, setLoading] = useState(true)
  const [request, setRequest] = useState<ReopenRequest | null>(null)
  const [response, setResponse] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayer(open, onBack)

  useEffect(() => {
    if (!open) { setRequest(null); setResponse(''); setError(''); return }
    let mounted = true
    void readDeveloperKey().then((record) => { if (mounted) { setKey(record); setLoading(false) } })
      .catch(() => { if (mounted) { setError('無法讀取此裝置的授權金鑰'); setLoading(false) } })
    return () => { mounted = false }
  }, [open])

  const provision = async () => {
    setBusy(true); setError('')
    try { setKey(await createDeveloperKey()) }
    catch { setError('建立金鑰失敗，請確認瀏覽器允許保存網站資料') }
    finally { setBusy(false) }
  }
  const scanRequest = (text: string) => {
    try {
      const next = decodeReopenRequest(text)
      if (!requestIsCurrent(next)) throw new Error('請求已過期，請在帳單頁重新產生')
      setRequest(next); setResponse(''); setError('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : '無法讀取請求 QR') }
  }
  const authorize = async () => {
    if (!key || !request) return
    setBusy(true); setError('')
    try { setResponse(encodeReopenResponse(await authorizeReopen(key.privateKey, request))) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '無法產生授權 QR') }
    finally { setBusy(false) }
  }
  const trustedKey = trustedReopenPublicKey()
  const activated = !!key && !!trustedKey && key.publicKey === trustedKey

  return <section className={'page developer-page' + (open ? ' open' : '')} aria-label="開發者授權" aria-hidden={!open} inert={!open}>
    <div className="page-head">
      <button type="button" className="back" onClick={onBack}><Icon name="left" />設定</button>
      <h1>開發者授權</h1><span />
    </div>
    {loading ? <p>正在檢查此裝置…</p> : !trustedKey ? <div className="card unlock-panel">
      <h2>首次建立授權金鑰</h2>
      <p>請只在開發者自己的手機建立。私人金鑰只存在這支手機，不會放入帳本備份。</p>
      {key ? <>
        <p>金鑰已建立。請複製下方公鑰，用於下一版 CJ 的授權設定。</p>
        <textarea readOnly value={key.publicKey} aria-label="開發者公鑰" />
        <button type="button" className="btn-secondary" onClick={() => {
          if (!navigator.clipboard) { setError('無法複製，請選取上方公鑰'); return }
          void navigator.clipboard.writeText(key.publicKey).catch(() => setError('無法複製，請選取上方公鑰'))
        }}>複製公鑰</button>
      </> : <button type="button" className="btn-primary" disabled={busy} onClick={() => void provision()}>建立開發者金鑰</button>}
    </div> : !activated ? <div className="card unlock-panel"><p>此裝置未啟用開發者授權。</p></div> : <div className="card unlock-panel">
      <h2>產生授權 QR</h2>
      {!request && <><p>請先在使用者手機開啟已完成帳單，掃描它顯示的請求 QR。</p><QrScanner onScan={scanRequest} /></>}
      {request && !response && <>
        <p>帳單：{request.paymentName} · {monthKeyLabel(request.statementMonth)}</p>
        <p>帳單識別：{request.statementId.slice(0, 8)}</p>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void authorize()}>產生授權 QR</button>
        <button type="button" className="btn-secondary" onClick={() => setRequest(null)}>重新掃描請求</button>
      </>}
      {response && <>
        <p>請在使用者手機掃描這張授權 QR；5 分鐘內有效，只能用於這份帳單。</p>
        <QrCodeImage value={response} label="重新開啟核對授權 QR" />
        <button type="button" className="btn-secondary" onClick={() => { setRequest(null); setResponse('') }}>完成，掃描下一份</button>
      </>}
    </div>}
    {error && <p className="range-note" role="alert">{error}</p>}
  </section>
}
