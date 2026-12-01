/** 台新綜合對帳單：帳戶流水與金融卡消費帳單是兩份獨立證據。 */
import type { EntryKind } from '../db/types'
import { findDates, toHalfWidth } from './text'

export interface AccountEntry {
  accountKey: string
  accountLast4: string
  txDate: string
  merchant: string
  amount: number
  kind: EntryKind
  raw: string
}

const HEADER = /帳號.*日期.*摘要.*支出金額.*存入金額.*帳戶餘額/
const START = /^((?=\S*\d{4})\S{6,})\s+(\d{4})[/.](\d{1,2})[/.](\d{1,2})\s+(.+)$/
const AMOUNT = /\$?\s*([\d,]+)(?:\.00)?/
const FLOW: [RegExp, 1 | -1, EntryKind][] = [
  [/刷卡退貨|刷卡退款|刷退/, -1, 'refund'],
  [/刷卡消費/, 1, 'purchase'],
  [/手續費|費用/, 1, 'fee'],
  [/CD存款|轉帳存入|轉帳轉入|匯入|存入|入帳/, -1, 'deposit'],
  [/CD提領|CD提款|提款|提領/, 1, 'withdrawal'],
  [/CD轉出|轉帳支取|轉帳轉出|媒體轉帳|轉出|匯出|繳費/, 1, 'transfer_out'],
]

export function isTaishinAccount(lines: readonly string[]): boolean {
  const text = lines.map(toHalfWidth).join('\n')
  return /台新/.test(text) && (/綜合\s*對帳單/.test(text) || HEADER.test(text))
}

export function parseTaishinAccount(lines: readonly string[]) {
  const text = lines.map(toHalfWidth).join('\n')
  const titleMonth = text.match(/綜合\s*對帳單\s*(\d{4})\s*年\s*(\d{1,2})\s*月/)
  const month = titleMonth ? `${titleMonth[1]}-${titleMonth[2].padStart(2, '0')}` : null
  const end = month ? `${month}-${new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate()}` : null
  const printedPeriod = text.match(/資\s*料\s*期\s*間\s*[:：]?\s*((?:\d{3,4}[/.-]\d{1,2}[/.-]\d{1,2})\s*[~～–至到-]\s*(?:\d{3,4}[/.-]\d{1,2}[/.-]\d{1,2}))/)
  const printedDates = printedPeriod ? findDates(printedPeriod[1]) : []
  const hasPrintedPeriod = printedDates.length === 2 && printedDates[0] <= printedDates[1]
  const entries: AccountEntry[] = []
  const unreadLines: string[] = []
  let inTable = false
  const lastBalance = new Map<string, number>()
  for (const original of lines) {
    const line = toHalfWidth(original).trim()
    if (/綜合|對帳單/.test(line)) { inTable = true; continue }
    if (HEADER.test(line)) { inTable = true; continue }
    if (!inTable) continue
    const start = line.match(START)
    if (!start) {
      if (/\d{4}[/.]\d{1,2}[/.]\d{1,2}/.test(line) && /\$\s*[\d,]+/.test(line)) unreadLines.push(original)
      continue
    }
    const [, account, year, mm, dd, rest] = start
    const m = rest.match(/^(.+?)\s{2,}(\$?\s*[\d,]+(?:\.00)?)(?:\s{2,}|\s+)(\$?\s*[\d,]+(?:\.00)?)(?:\s+(.+))?$/)
      ?? rest.match(/^([^\d$]+?)\s+(\$[\d,]+)\s+(\$[\d,]+)(?:\s+(.+))?$/)
    if (!m) { unreadLines.push(original); continue }
    const action = m[1].trim()
    const flow = FLOW.find(([pattern]) => pattern.test(action))
    const amount = Number(m[2].match(AMOUNT)?.[1].replace(/,/g, ''))
    const balance = Number(m[3].match(AMOUNT)?.[1].replace(/,/g, ''))
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(balance)) { unreadLines.push(original); continue }
    const previous = lastBalance.get(account)
    lastBalance.set(account, balance)
    const balanceDirection = previous === undefined || Math.abs(balance - previous) !== amount ? null
      : balance < previous ? 1 : -1
    if (previous !== undefined && balanceDirection === null) { unreadLines.push(original); continue }
    if (flow && balanceDirection !== null && flow[1] !== balanceDirection) { unreadLines.push(original); continue }
    const direction = balanceDirection ?? flow?.[1]
    if (!direction) { unreadLines.push(original); continue }
    const kind = flow?.[2] ?? (direction === 1 ? 'transfer_out' : 'deposit')
    const merchant = (m[4] ?? '').trim() || action
    entries.push({ accountKey: account, accountLast4: account.replace(/\D/g, '').slice(-4),
      txDate: `${year}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`, merchant,
      amount: amount * direction, kind, raw: original })
  }
  const warnings: string[] = []
  if (!month) warnings.push('無法辨識帳單月份，請檢查帳單標題')
  if (!entries.length) warnings.push('沒有讀到帳戶流水，請檢查 PDF 是否為文字版')
  if (unreadLines.length) warnings.push(`有 ${unreadLines.length} 行帳戶流水無法辨識，請逐筆校正`)
  warnings.push('請對照原始帳單，確認支出、存入及每個帳戶的明細完整')
  return { periodStart: hasPrintedPeriod ? printedDates[0] : month ? `${month}-01` : null,
    periodEnd: hasPrintedPeriod ? printedDates[1] : end, entries, unreadLines, warnings }
}
