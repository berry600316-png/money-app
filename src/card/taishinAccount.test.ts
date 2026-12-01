import { describe, expect, it } from 'vitest'
import { isTaishinAccount, parseTaishinAccount } from './taishinAccount'
import { parseStatement } from './statementParser'

const lines = [
  '台新銀行綜合對帳單 2026年10月份',
  '帳號 日期 摘要 支票號碼 支出金額 存入金額 帳戶餘額 備註',
  '201210****4235 2026/10/01 刷卡消費  $220  $61,213  連加*何佳佳蔥油餅',
  '201210****4235 2026/10/02 轉帳存入  $200  $61,413  轉出207910****3368朱輝哥',
  '201210****4235 2026/10/05 轉帳支取  $100  $61,313  您的付扣款',
  '201210****4235 2026/10/05 CD存款  $3,500  $64,813  ATM 812-00201210****4235',
  '201210****4235 2026/10/06 CD轉出  $5,500  $59,313  網路跨行轉帳',
  '201210****4235 2026/10/07 刷卡退貨  $160  $59,473  連加*LINE禮物',
]

describe('Taishin comprehensive account statement', () => {
  it('reads debit and credit flows separately and ignores running balance', () => {
    expect(isTaishinAccount(lines)).toBe(true)
    expect(parseStatement(lines).statementType).toBe('bank_account')
    const result = parseTaishinAccount(lines)
    expect(result.entries.map((e) => [e.txDate, e.amount, e.kind])).toEqual([
      ['2026-10-01', 220, 'purchase'], ['2026-10-02', -200, 'deposit'],
      ['2026-10-05', 100, 'transfer_out'], ['2026-10-05', -3500, 'deposit'],
      ['2026-10-06', 5500, 'transfer_out'], ['2026-10-07', -160, 'refund'],
    ])
    expect(result.unreadLines).toEqual([])
    expect(result.periodEnd).toBe('2026-10-31')
  })

  it('does not guess an unknown flow direction', () => {
    const result = parseTaishinAccount([...lines.slice(0, 2), '201210****4235 2026/10/08 不明項目  $90  $60,000  備註'])
    expect(result.entries).toEqual([])
    expect(result.unreadLines).toHaveLength(1)
  })

  it('accepts a split header, infers an unknown description from balance movement and preserves full masked account keys', () => {
    const result = parseTaishinAccount([
      '台新銀行綜合對帳單 2026年10月份', '帳號 日期 摘要 支票號碼', '支出金額 存入金額 帳戶餘額 備註',
      '201210****4235 2026/10/01 刷卡消費  $100  $900  A',
      '201210****4235 2026/10/02 特殊往來  $200  $1,100  B',
      '302210****4235 2026/10/01 刷卡消費  $50  $450  C',
      '201210****4235 2026/10/03 刷卡消費 壞掉的欄位 $80',
    ])
    expect(result.entries.map((e) => [e.accountKey, e.amount])).toEqual([
      ['201210****4235', 100], ['201210****4235', -200], ['302210****4235', 50],
    ])
    expect(result.unreadLines).toHaveLength(1)
    expect(parseStatement(['台新銀行 綜合', '對帳單 2026年10月份', ...lines.slice(2)]).statementType).toBe('bank_account')
  })

  it('uses the printed data period instead of guessing from the title month', () => {
    const source = [lines[0], '資料期間：2026/09/26~2026/10/25', ...lines.slice(1)]
    const parsed = parseStatement(source)
    expect(parsed.periodStart).toBe('2026-09-26')
    expect(parsed.periodEnd).toBe('2026-10-25')
    expect(parsed.closingDate).toBe('2026-10-25')
  })

  it('reads a data-period label split across extracted PDF lines', () => {
    const source = [lines[0], '資 料 期 間：', '2026/10/03 ～ 2026/10/29', ...lines.slice(1)]
    expect(parseTaishinAccount(source)).toMatchObject({ periodStart: '2026-10-03', periodEnd: '2026-10-29' })
  })
})
