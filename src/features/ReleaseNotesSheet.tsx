import { BottomSheet } from '../ui/BottomSheet'
import { Overlay } from '../ui/overlay'

// Keep this copy about what people can do. Update it together with the app version before each release.
const release = {
  version: '1.9.13',
  previousVersion: '1.9.12',
  changes: [
    {
      title: '切換帳單更方便',
      detail: '核對頁上方可以直接切換不同帳單，不用再滑到頁面底部找。',
    },
    {
      title: '綜合對帳單更容易自動對上',
      detail: '同金額的記帳有好幾筆時，會優先找帳單月份中日期最接近的那筆；仍有疑問才請你手動確認。',
    },
    {
      title: '帳單期間自動帶入',
      detail: '匯入台新綜合對帳單時，會讀取帳單上的資料期間。需要修改時，點開匯入畫面的「資料期間」即可調整。',
    },
  ],
} as const

export function ReleaseNotesSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const current = release.version === __APP_VERSION__
  return (
    <Overlay>
      <BottomSheet
        open={open}
        onClose={onClose}
        labelledBy="release-notes-title"
        className="release-notes-sheet"
        head={
          <div className="sheet-bar">
            <span />
            <h2 id="release-notes-title">這次更新了什麼</h2>
            <button type="button" className="txt-btn strong" onClick={onClose}>完成</button>
          </div>
        }
      >
        <div className="release-notes-body">
          <p className="release-notes-version">Cai Jie {__APP_VERSION__}</p>
          {current ? (
            <>
              <p className="release-notes-compare">相較於 {release.previousVersion}</p>
              <ul className="release-notes-list">
                {release.changes.map((change) => (
                  <li key={change.title}>
                    <h3>{change.title}</h3>
                    <p>{change.detail}</p>
                  </li>
                ))}
              </ul>
            </>
          ) : <p className="release-notes-compare">這個版本的更新內容尚未整理。</p>}
        </div>
      </BottomSheet>
    </Overlay>
  )
}
