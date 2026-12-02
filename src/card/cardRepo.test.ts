import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { createReopenGrant, generateDeveloperKey } from './reopenAuthorization'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildBackup, parseBackup } from '../backup/format'
import { readAllData, restoreBackup, restoreRange, undoRestore } from '../backup/store'
import { MoneyDB } from '../db/db'
import { addPaymentMethod, addTransaction, deleteTransaction, MoneyError, updateTransaction } from '../db/repo'
import { DEFAULT_CATEGORIES } from '../db/defaults'
import {
  commitNotificationImport,
  DEFAULT_CARDS_SETTING,
  deferToNext,
  explainEntryWithReason,
  getDefaultCards,
  deleteStatement,
  matchManually,
  confirmBookOnly,
  completeStatementReview,
  reserveReopenGrant,
  reopenStatementReview,
  updateStatementEntry,
  updateEntryExplanationReason,
  reconfirmPair,
  recordFromEntry,
  recordFromEntryInput,
  saveAutoPairs,
  saveStatement,
  applyStatementAmount,
  type StatementInput,
} from './cardRepo'
import { capture, SIM_NOTIFICATION_ADAPTER, SIM_NOTIFICATIONS, SIM_STATEMENT_LINES } from './fixtures'
import { planImport } from './importPlan'
import { reconcile } from './reconcile'
import { reconcileLedger } from './ledgerReconcile'
import { parseStatementLines } from './statementParser'
import { addReconReason, LAST_RECON_REASON_KEY, renameReconReason } from './reconReasons'

let d: MoneyDB
let n = 0
const now = new Date(2026, 9, 20, 9, 0)
let cardId = ''

beforeEach(async () => {
  d = new MoneyDB(`card-${n++}`)
  await d.open()
  cardId = (await addPaymentMethod({ name: '台新 Richart', type: 'credit_card', bank: '台新', cardLast4: '1234' }, d)).id
})
afterEach(() => { vi.unstubAllEnvs(); d.close() })

async function plan(bodies: string[], ids?: string[]) {
  return planImport({
    captures: bodies.map((body, i) => capture({ body, captureId: ids?.[i] ?? `c${i}` })),
    knownCaptureIds: new Set((await d.importedNotifications.toArray()).map((x) => x.captureId)),
    transactions: await d.transactions.toArray(),
    paymentMethods: await d.paymentMethods.toArray(),
    categories: DEFAULT_CATEGORIES,
    history: [],
    defaultCards: {},
    adapters: [SIM_NOTIFICATION_ADAPTER],
    // These cases test the card import path through the (switched-off) generic reader (D-128).
    generic: true,
    now,
  })
}

const statementInput = (): StatementInput => {
  const p = parseStatementLines(SIM_STATEMENT_LINES)
  return { paymentMethodId: cardId, bank: '台新', statementMonth: '2026-10', periodStart: p.periodStart, periodEnd: p.periodEnd, dueDate: p.dueDate, fileHash: 'hash-1', fileName: 'oct.pdf', adapter: 'generic', confirmed: false, entries: p.entries }
}

describe('payment methods as cards (D-80)', () => {
  it('stores bank and last four digits only for credit cards', async () => {
    expect(await d.paymentMethods.get(cardId)).toMatchObject({ bank: '台新', cardLast4: '1234' })
    const cash = await addPaymentMethod({ name: '零錢包', type: 'cash', bank: 'x', cardLast4: '1111' }, d)
    expect(cash.bank).toBeUndefined()
    await expect(addPaymentMethod({ name: 'bad', type: 'credit_card', cardLast4: '12' }, d)).rejects.toThrow('末四碼')
  })
})

describe('notification import (Phase 1)', () => {
  it('imports once; the same file again adds nothing (D-83)', async () => {
    const rows = await plan([SIM_NOTIFICATIONS.convenience, SIM_NOTIFICATIONS.refund])
    const s1 = await commitNotificationImport(rows, { files: 1 }, d, now)
    expect(s1).toMatchObject({ imported: 1, skipped: 1 })
    const t = (await d.transactions.toArray())[0]
    expect(t).toMatchObject({ amount: 85, merchant: '全家便利商店', paymentMethodId: cardId, source: 'notification', externalId: 'c0', type: 'expense' })
    const again = await plan([SIM_NOTIFICATIONS.convenience, SIM_NOTIFICATIONS.refund])
    expect(again.map((r) => r.status)).toEqual(['duplicate', 'duplicate'])
    const s2 = await commitNotificationImport(again, { files: 1 }, d, now)
    expect(s2.imported).toBe(0)
    expect(await d.transactions.count()).toBe(1)
  })
  it('rejects the whole batch when a chosen row has no card, writing nothing', async () => {
    const rows = (await plan(['於10/11 14:05在全家消費NT$85'])).map((r) => ({ ...r, include: true, paymentMethodId: null }))
    await expect(commitNotificationImport(rows, { files: 1 }, d, now)).rejects.toBeInstanceOf(MoneyError)
    expect(await d.transactions.count()).toBe(0)
    expect(await d.importedNotifications.count()).toBe(0)
  })
  it('remembers the chosen card per source app, keeping the choices of other apps (D-84)', async () => {
    await d.settings.put({ key: DEFAULT_CARDS_SETTING, value: { 'Other Bank': 'cash' } })
    const rows = (await plan(['於10/11 14:05在全家消費NT$85'])).map((r) => ({ ...r, paymentMethodId: cardId }))
    await commitNotificationImport(rows, { files: 1, rememberCards: { 'Richart Life': cardId } }, d, now)
    expect(await getDefaultCards(d)).toEqual({ 'Other Bank': 'cash', 'Richart Life': cardId })
  })
})

describe('statements (Phase 2)', () => {
  it('saves entries; the same file or the same card+month cannot be imported twice (D-88)', async () => {
    const st = await saveStatement(statementInput(), {}, d, now)
    expect(st.parseStatus).toBe('needs_review')
    expect(await d.statementEntries.where('statementId').equals(st.id).count()).toBe(7)
    await expect(saveStatement(statementInput(), {}, d, now)).rejects.toThrow('已經匯入過')
    await expect(saveStatement({ ...statementInput(), fileHash: 'hash-2' }, {}, d, now)).rejects.toThrow('已經有帳單')
    const replaced = await saveStatement({ ...statementInput(), fileHash: 'hash-2' }, { replaceId: st.id }, d, now)
    expect(await d.cardStatements.count()).toBe(1)
    expect(await d.statementEntries.where('statementId').equals(replaced.id).count()).toBe(7)
  })
  it('rejects bad entries without writing', async () => {
    await expect(saveStatement({ ...statementInput(), entries: [] }, {}, d, now)).rejects.toThrow('沒有任何')
    const bad = statementInput()
    bad.entries[0] = { ...bad.entries[0], amount: 1.5 }
    await expect(saveStatement(bad, {}, d, now)).rejects.toThrow('金額')
    expect(await d.cardStatements.count()).toBe(0)
  })
})

describe('reconciliation decisions (Phase 3)', () => {
  it('lets a book record be confirmed without a reason, and replaces that mark with a later statement pair', async () => {
    const st = await saveStatement({ ...statementInput(), entries: [statementInput().entries[0]] }, {}, d, now)
    const book = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 85, merchant: '全家', date: '2026-10-05', note: '' }, d, now)
    await confirmBookOnly(st.id, book.id, d, now)
    expect((await d.reconciliations.toArray())[0]).toMatchObject({ status: 'explained', note: '', transactionId: book.id })
    const entry = (await d.statementEntries.toArray())[0]
    await matchManually(st.id, entry.id, book.id, '', d, now)
    expect((await d.reconciliations.toArray())).toHaveLength(1)
    expect((await d.reconciliations.toArray())[0].status).toBe('matched')
  })

  it('corrects one imported statement line without changing the book, and removes its old pair', async () => {
    const input = statementInput()
    const st = await saveStatement({ ...input, entries: [input.entries[0]] }, {}, d, now)
    const entry = (await d.statementEntries.toArray())[0]
    const book = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 85, merchant: '全家', date: '2026-10-05', note: '' }, d, now)
    await matchManually(st.id, entry.id, book.id, '', d, now)
    await updateStatementEntry(st.id, entry.id, { merchant: '已修正', amount: 90, txDate: '2026-10-05', postDate: null, kind: 'purchase' }, d, now)
    expect(await d.reconciliations.count()).toBe(0)
    expect((await d.transactions.get(book.id))!.amount).toBe(85)
    expect((await d.statementEntries.get(entry.id))!.amount).toBe(90)
  })

  it('persists a completed dual-progress snapshot until the user reopens the month', async () => {
    const input = statementInput()
    const st = await saveStatement({ ...input, entries: [input.entries[0]] }, {}, d, now)
    const entry = (await d.statementEntries.toArray())[0]
    const book = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 85, merchant: '全家', date: '2026-10-05', note: '' }, d, now)
    await matchManually(st.id, entry.id, book.id, '', d, now)
    await completeStatementReview(st.id, d, now)
    expect((await d.cardStatements.get(st.id))?.reviewCompleted).toMatchObject({ bookDone: 1, bookTotal: 1, statementDone: 1, statementTotal: 1 })
    const backup = parseBackup(JSON.stringify(buildBackup(await readAllData(d), now)))
    expect(backup.cardStatements[0].reviewCompleted?.statementDone).toBe(1)
    expect(await saveAutoPairs(st.id, [{ entryId: entry.id, transactionId: book.id }], d, now)).toBe(0)
    const developer = await generateDeveloperKey()
    const grant = await createReopenGrant(developer.privateKey)
    vi.stubEnv('VITE_REOPEN_PUBLIC_KEY', developer.publicKey)
    await reserveReopenGrant(st.id, grant, d)
    await expect(reserveReopenGrant(st.id, grant, d)).rejects.toThrow('已使用')
    await reopenStatementReview(st.id, grant, d)
    expect((await d.cardStatements.get(st.id))?.reviewCompleted).toBeUndefined()
    await completeStatementReview(st.id, d, now)
    await expect(reopenStatementReview(st.id, grant, d)).rejects.toThrow('已使用')
    expect((await d.cardStatements.get(st.id))?.reviewCompleted).toBeDefined()
  })

  it('completes October with a deferred purchase and pairs it when November posts it', async () => {
    const later = new Date(2026, 10, 20, 9, 0)
    const input = statementInput()
    const october = await saveStatement({ ...input, periodStart: '2026-10-01', periodEnd: '2026-10-31',
      entries: [{ ...input.entries[0], txDate: '2026-10-05', postDate: '2026-10-05', amount: 85, kind: 'purchase' }] }, {}, d, later)
    const paid = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 85, merchant: '已入帳', date: '2026-10-05', note: '' }, d, later)
    const waiting = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 100, merchant: '跨月消費', date: '2026-10-25', note: '' }, d, later)
    await matchManually(october.id, (await d.statementEntries.where('statementId').equals(october.id).first())!.id, paid.id, '', d, later)
    await deferToNext(october.id, waiting.id, d, later)
    await completeStatementReview(october.id, d, later)
    const completed = (await d.cardStatements.get(october.id))!.reviewCompleted
    expect(completed).toMatchObject({ bookDone: 1, bookTotal: 1, statementDone: 1, statementTotal: 1 })

    const november = await saveStatement({ ...input, statementMonth: '2026-11', periodStart: '2026-11-01', periodEnd: '2026-11-30',
      fileHash: 'november-hash', fileName: 'nov.pdf', entries: [{ ...input.entries[0], txDate: '2026-10-25', postDate: '2026-11-01', amount: 100, kind: 'purchase' }] }, {}, d, later)
    const nextEntry = (await d.statementEntries.where('statementId').equals(november.id).first())!
    expect(await saveAutoPairs(november.id, [{ entryId: nextEntry.id, transactionId: waiting.id }], d, later)).toBe(1)
    expect((await d.reconciliations.where('transactionId').equals(waiting.id).first())).toMatchObject({ status: 'matched', statementId: november.id, entryId: nextEntry.id })
    expect((await d.cardStatements.get(october.id))?.reviewCompleted).toEqual(completed)
    expect((await d.transactions.get(waiting.id))?.occurredAt).toContain('2026-10-25')
  })

  it('requires a decision in November when a deferred October purchase is still missing', async () => {
    const later = new Date(2026, 10, 20, 9, 0)
    const input = statementInput()
    const october = await saveStatement({ ...input, entries: [{ ...input.entries[0], txDate: '2026-10-05', postDate: '2026-10-05', amount: 85 }] }, {}, d, later)
    const paid = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 85, merchant: '已入帳', date: '2026-10-05', note: '' }, d, later)
    const waiting = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 100, merchant: '還沒入帳', date: '2026-10-25', note: '' }, d, later)
    await matchManually(october.id, (await d.statementEntries.where('statementId').equals(october.id).first())!.id, paid.id, '', d, later)
    await deferToNext(october.id, waiting.id, d, later)
    await completeStatementReview(october.id, d, later)
    const november = await saveStatement({ ...input, statementMonth: '2026-11', fileHash: 'november-hash',
      entries: [{ ...input.entries[0], txDate: '2026-11-02', postDate: '2026-11-02', amount: 50 }] }, {}, d, later)
    const current = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: cardId, amount: 50, merchant: '本月消費', date: '2026-11-02', note: '' }, d, later)
    await matchManually(november.id, (await d.statementEntries.where('statementId').equals(november.id).first())!.id, current.id, '', d, later)
    await expect(completeStatementReview(november.id, d, later)).rejects.toThrow('還有未處理項目')
  })

  async function setup() {
    const st = await saveStatement({ ...statementInput(), confirmed: true }, {}, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
    const base = { type: 'expense' as const, categoryId: 'food', paymentMethodId: cardId, note: '' }
    const fam = await addTransaction({ ...base, amount: 85, merchant: '全家', date: '2026-09-18' }, d, now)
    const cpc = await addTransaction({ ...base, amount: 1000, merchant: '中油', date: '2026-10-05' }, d, now)
    const louisa = await addTransaction({ ...base, amount: 150, merchant: '路易莎', date: '2026-09-28' }, d, now)
    return { st, entries, fam, cpc, louisa }
  }
  const run = async (stId: string) =>
    reconcile({
      statement: (await d.cardStatements.get(stId))!,
      entries: await d.statementEntries.where('statementId').equals(stId).toArray(),
      transactions: await d.transactions.toArray(),
      recons: await d.reconciliations.toArray(),
    })

  it('auto pairs are saved and then show as matched', async () => {
    const { st } = await setup()
    const netflix = await addTransaction({ type: 'expense', categoryId: 'fun', paymentMethodId: cardId, amount: 390, merchant: 'NETFLIX.COM', date: '2026-10-01', note: '' }, d, now)
    const r = reconcileLedger({ statement: st, statements: [st], entries: await d.statementEntries.where('statementId').equals(st.id).toArray(), transactions: await d.transactions.toArray(), recons: [], paymentMethods: await d.paymentMethods.toArray() })
    // The September purchase in this October statement also has a unique September book record.
    expect(await saveAutoPairs(st.id, r.autoPairs, d, now)).toBe(2)
    const r2 = reconcileLedger({ statement: st, statements: [st], entries: await d.statementEntries.where('statementId').equals(st.id).toArray(), transactions: await d.transactions.toArray(), recons: await d.reconciliations.toArray(), paymentMethods: await d.paymentMethods.toArray() })
    expect(r2.autoPairs).toEqual([])
    expect(r2.items.find((i) => i.kind === 'matched' && i.tx.id === netflix.id)).toBeTruthy()
  })
  it('marks newly imported bank statements and saves the automatic matching basis for review', async () => {
    const bank = await addPaymentMethod({ name: '台新帳戶', type: 'bank' }, d)
    const sample = statementInput()
    const st = await saveStatement({ ...sample, paymentMethodId: bank.id, statementType: 'bank_account', fileHash: 'bank-hash',
      entries: [{ ...sample.entries[0], txDate: '2026-10-20', postDate: null, amount: 35, merchant: '連加*早點 Morni' }] }, {}, d, now)
    expect(st.bankAutoMatchVersion).toBe(2)
    expect(parseBackup(JSON.stringify(buildBackup(await readAllData(d), now))).cardStatements[0].bankAutoMatchVersion).toBe(2)
    const book = await addTransaction({ type: 'expense', categoryId: 'food', paymentMethodId: bank.id,
      amount: 35, merchant: 'Morni', date: '2026-10-14', note: '' }, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).toArray()
    const result = reconcileLedger({ statement: st, statements: [st], entries, transactions: [book], recons: [],
      paymentMethods: await d.paymentMethods.toArray() })
    expect(result.autoPairs).toEqual([{ entryId: entries[0].id, transactionId: book.id, basis: 'merchant' }])
    expect(await saveAutoPairs(st.id, result.autoPairs, d, now)).toBe(1)
    expect((await d.reconciliations.where('entryId').equals(entries[0].id).first())?.note).toContain('依商家名稱自動配對')
  })
  it('can change an explained statement reason without clearing its check or changing old reason options', async () => {
    const st = await saveStatement({ ...statementInput(), confirmed: true }, {}, d, now)
    const entry = (await d.statementEntries.where('statementId').equals(st.id).toArray())[0]
    const oldReason = await addReconReason('原原因', d)
    await explainEntryWithReason(st.id, entry.id, oldReason.id, d, now)
    const before = (await d.reconciliations.where('entryId').equals(entry.id).first())!
    await renameReconReason(oldReason.id, '新原因', d)
    expect((await d.reconciliations.get(before.id))?.note).toBe('原原因')
    await updateEntryExplanationReason(before.id, oldReason.id, d)
    expect(await d.reconciliations.get(before.id)).toMatchObject({ status: 'explained', note: '新原因', createdAt: before.createdAt })
    expect((await d.settings.get(LAST_RECON_REASON_KEY))?.value).toBe(oldReason.id)
  })
  it('back-fill a bank-only entry: one step creates the expense AND the pair (§8.1)', async () => {
    const { st, entries } = await setup()
    const netflix = entries.find((e) => e.merchant.includes('NETFLIX'))!
    const t = await recordFromEntry(st.id, netflix.id, 'fun', d, now)
    expect(t).toMatchObject({ amount: 390, merchant: 'NETFLIX.COM', paymentMethodId: cardId, source: 'statement', categoryId: 'fun' })
    expect(new Date(t.occurredAt).getDate()).toBe(1) // purchase date, not the posting date
    const r = await run(st.id)
    expect(r.items.find((i) => 'entry' in i && i.entry.id === netflix.id)?.kind).toBe('matched')
  })
  it('saves an edited ordinary entry and its statement pair together with the differences', async () => {
    const { st, entries } = await setup()
    const netflix = entries.find((e) => e.merchant.includes('NETFLIX'))!
    const cash = (await d.paymentMethods.toArray()).find((p) => p.type === 'cash')!
    const input = { type: 'expense' as const, amount: 400, merchant: '我習慣的店名', categoryId: 'fun',
      paymentMethodId: cash.id, date: '2026-10-02', time: '08:30', note: '補記調整' }
    const saved = await recordFromEntryInput(st.id, netflix.id, input, d, now)
    expect(saved).toMatchObject({ amount: 400, merchant: '我習慣的店名', categoryId: 'fun', paymentMethodId: cash.id,
      note: '補記調整', source: 'manual' })
    const decision = (await d.reconciliations.where('entryId').equals(netflix.id).first())!
    expect(decision).toMatchObject({ transactionId: saved.id, status: 'matched', method: 'created' })
    expect(decision.note).toContain('金額不同')
    expect(decision.note).toContain('付款方式不同')
    expect(decision.note).toContain('日期不同')
    expect(decision.note).toContain('名稱不同')
    await expect(recordFromEntryInput(st.id, netflix.id, input, d, now)).rejects.toThrow('已經有配對')
    expect((await d.transactions.toArray()).filter((tx) => tx.merchant === '我習慣的店名')).toHaveLength(1)
  })
  it('can pair a newly recorded income even when the statement line was a purchase', async () => {
    const { st, entries } = await setup()
    const netflix = entries.find((e) => e.merchant.includes('NETFLIX'))!
    const cash = (await d.paymentMethods.toArray()).find((p) => p.type === 'cash')!
    const saved = await recordFromEntryInput(st.id, netflix.id, { type: 'income', amount: 390,
      merchant: '自行確認收入', categoryId: 'other_income', paymentMethodId: cash.id,
      date: '2026-10-01', time: '09:00', note: '' }, d, now)
    expect(saved.type).toBe('income')
    expect((await d.reconciliations.where('entryId').equals(netflix.id).first())?.note).toContain('收支類型不同')
  })
  it('amount difference: the record is only changed when the user asks; its date never changes (§8.3)', async () => {
    const { st, entries, cpc } = await setup()
    const e = entries.find((x) => x.amount === 1015)!
    await applyStatementAmount(st.id, e.id, cpc.id, d, now)
    const after = (await d.transactions.get(cpc.id))!
    expect(after.amount).toBe(1015)
    expect(after.occurredAt).toBe(cpc.occurredAt)
    expect((await run(st.id)).items.find((i) => 'entry' in i && i.entry.id === e.id)?.kind).toBe('matched')
  })
  it('one-to-one: a record already paired cannot be paired again', async () => {
    const { st, entries, fam } = await setup()
    await matchManually(st.id, entries[0].id, fam.id, '', d, now)
    await expect(matchManually(st.id, entries[1].id, fam.id, '', d, now)).rejects.toThrow('已經和其他')
  })
  it('manually pairs different types, payment methods and amounts without changing the book record', async () => {
    const { st, entries, fam } = await setup()
    const income = await addTransaction({ type: 'income', amount: 85, merchant: 'x', categoryId: 'salary', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    const cash = await addTransaction({ type: 'expense', amount: 85, merchant: '全家', categoryId: 'food', paymentMethodId: 'cash', date: '2026-09-18', note: '' }, d, now)
    await matchManually(st.id, entries[0].id, income.id, '', d, now)
    await matchManually(st.id, entries[1].id, cash.id, '', d, now)
    const decisions = await d.reconciliations.toArray()
    expect(decisions.find((r) => r.transactionId === income.id)?.note).toContain('收支類型不同')
    expect(decisions.find((r) => r.transactionId === cash.id)?.note).toContain('付款方式不同')
    expect((await d.transactions.get(income.id))?.type).toBe('income')
    expect((await d.transactions.get(cash.id))?.paymentMethodId).toBe('cash')
    expect((await run(st.id)).items.filter((i) => i.kind === 'matched')).toHaveLength(2)
    await updateTransaction(income.id, { type: 'expense', amount: 85, merchant: 'x', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    expect((await run(st.id)).items.find((i) => 'entry' in i && i.entry.id === entries[0].id)?.kind).toBe('broken')
    await reconfirmPair(decisions.find((r) => r.transactionId === income.id)!.id, d, now)
    await matchManually(st.id, entries[2].id, fam.id, '', d, now)
    await updateTransaction(fam.id, { type: 'expense', amount: 86, merchant: '全家', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    const broken = (await d.reconciliations.toArray()).find((r) => r.transactionId === fam.id)!
    await reconfirmPair(broken.id, d, now)
    expect((await run(st.id)).items.find((i) => 'entry' in i && i.entry.id === entries[2].id)?.kind).toBe('matched')
    expect(await d.reconciliations.count()).toBe(3)
  })
  it('unticked suspected duplicates are not remembered, so they can be imported later', async () => {
    const rows = (await plan([SIM_NOTIFICATIONS.convenience])).map((r) => ({ ...r, include: false }))
    await commitNotificationImport(rows, { files: 1 }, d, now)
    expect(await d.importedNotifications.count()).toBe(0)
    expect((await plan([SIM_NOTIFICATIONS.convenience]))[0].status).toBe('new')
  })

  it('defer to next statement keeps the record waiting, never deleted (§8.2)', async () => {
    const { st, louisa } = await setup()
    expect((await run(st.id)).items.find((i) => 'tx' in i && i.tx?.id === louisa.id)?.kind).toBe('book_only')
    await deferToNext(st.id, louisa.id, d, now)
    expect((await run(st.id)).items.find((i) => 'tx' in i && i.tx?.id === louisa.id)?.kind).toBe('pending_next')
    expect(await d.transactions.get(louisa.id)).toBeTruthy()
  })
  it('editing or deleting a paired record breaks the pair instead of staying "matched" (spec §10)', async () => {
    const { st, entries, fam } = await setup()
    await matchManually(st.id, entries[0].id, fam.id, '', d, now)
    await updateTransaction(fam.id, { type: 'expense', amount: 86, merchant: '全家', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    expect((await run(st.id)).items.find((i) => 'entry' in i && i.entry.id === entries[0].id)?.kind).toBe('broken')
    await deleteTransaction(fam.id, d)
    const b = (await run(st.id)).items.find((i) => 'entry' in i && i.entry.id === entries[0].id)
    expect(b?.kind === 'broken' && b.reason).toContain('刪除')
  })
  it('deleting a statement removes its entries and decisions', async () => {
    const { st, entries, fam } = await setup()
    await matchManually(st.id, entries[0].id, fam.id, '', d, now)
    await deleteStatement(st.id, d)
    expect(await d.statementEntries.count()).toBe(0)
    expect(await d.reconciliations.count()).toBe(0)
    expect(await d.transactions.get(fam.id)).toBeTruthy()
  })
})

describe('backups with card data (D-94)', () => {
  it('an older backup invalidates statement marks until its PDF is re-uploaded', async () => {
    const st = await saveStatement(statementInput(), {}, d, now)
    const entry = (await d.statementEntries.where('statementId').equals(st.id).first())!
    const tx = await addTransaction({ type: 'expense', amount: 85, merchant: '全家', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    await matchManually(st.id, entry.id, tx.id, '', d, now)
    const backup = JSON.parse(JSON.stringify(buildBackup(await readAllData(d), now)))
    backup.schemaVersion = 11
    const parsed = parseBackup(JSON.stringify(backup))
    expect(parsed.cardStatements[0].parseStatus).toBe('needs_reimport')
    expect(parsed.reconciliations).toEqual([])
  })
  it('full round trip keeps statements, entries, pairs and notifications identical', async () => {
    await commitNotificationImport(await plan([SIM_NOTIFICATIONS.convenience]), { files: 1 }, d, now)
    const st = await saveStatement(statementInput(), {}, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
    const t = (await d.transactions.toArray())[0]
    await matchManually(st.id, entries[0].id, t.id, '', d, now)
    const before = await readAllData(d)
    const other = new MoneyDB(`card-target-${n++}`)
    await other.open()
    await restoreBackup(parseBackup(JSON.stringify(buildBackup(before, now))), other, now)
    const after = await readAllData(other)
    const sort = <T extends { id: string }>(a: T[]) => [...a].sort((x, y) => x.id.localeCompare(y.id))
    for (const k of ['cardStatements', 'statementEntries', 'reconciliations', 'importedNotifications', 'importBatches', 'paymentMethods', 'transactions'] as const) {
      expect(sort(after[k] as { id: string }[])).toEqual(sort(before[k] as { id: string }[]))
    }
    other.close()
  })
  it('rejects backups with dangling or duplicate card links', async () => {
    const st = await saveStatement(statementInput(), {}, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
    const t = await addTransaction({ type: 'expense', amount: 85, merchant: '全家', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    await matchManually(st.id, entries[0].id, t.id, '', d, now)
    const b = JSON.parse(JSON.stringify(buildBackup(await readAllData(d), now)))
    expect(() => parseBackup(JSON.stringify({ ...b, cardStatements: [] }))).toThrow('對應的帳單')
    const dup = { ...b.reconciliations[0], id: 'dup' }
    expect(() => parseBackup(JSON.stringify({ ...b, reconciliations: [...b.reconciliations, dup] }))).toThrow('重複的核對配對')
    expect(() => parseBackup(JSON.stringify({ ...b, cardStatements: [b.cardStatements[0], { ...b.cardStatements[0], id: 'x' }] }))).toThrow('重複的帳單')
  })
  it('a backup taken after deleting a paired record still restores; the pair shows as broken (verifier finding)', async () => {
    const st = await saveStatement(statementInput(), {}, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
    const base = { type: 'expense' as const, categoryId: 'food', paymentMethodId: cardId, note: '' }
    const t = await addTransaction({ ...base, amount: 85, merchant: '全家', date: '2026-09-18' }, d, now)
    const lou = await addTransaction({ ...base, amount: 150, merchant: '路易莎', date: '2026-09-28' }, d, now)
    await matchManually(st.id, entries[0].id, t.id, '', d, now)
    await deferToNext(st.id, lou.id, d, now)
    await deleteTransaction(t.id, d)
    await deleteTransaction(lou.id, d)
    const parsed = parseBackup(JSON.stringify(buildBackup(await readAllData(d), now)))
    expect(parsed.reconciliations.map((r) => r.status)).toEqual(['matched']) // the note on a deleted record is dropped
    const other = new MoneyDB(`card-dangling-${n++}`)
    await other.open()
    await restoreBackup(parsed, other, now)
    const r = reconcile({ statement: st, entries, transactions: await other.transactions.toArray(), recons: await other.reconciliations.toArray() })
    expect(r.items.find((i) => 'entry' in i && i.entry.id === entries[0].id)?.kind).toBe('broken')
    other.close()
  })

  it('range restore leaves card data alone; a pair whose record was replaced shows as broken; undo restores', async () => {
    const st = await saveStatement(statementInput(), {}, d, now)
    const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
    const backup = parseBackup(JSON.stringify(buildBackup(await readAllData(d), now))) // no transactions yet
    const t = await addTransaction({ type: 'expense', amount: 85, merchant: '全家', categoryId: 'food', paymentMethodId: cardId, date: '2026-09-18', note: '' }, d, now)
    await matchManually(st.id, entries[0].id, t.id, '', d, now)
    const before = await readAllData(d)
    await restoreRange(backup, '2026-09-01', '2026-09-30', d, now)
    expect(await d.transactions.get(t.id)).toBeUndefined()
    expect(await d.reconciliations.count()).toBe(1) // kept, and now reported as broken by the engine
    const r = reconcile({ statement: st, entries, transactions: await d.transactions.toArray(), recons: await d.reconciliations.toArray() })
    expect(r.items.find((i) => 'entry' in i && i.entry.id === entries[0].id)?.kind).toBe('broken')
    await undoRestore(d)
    const back = await readAllData(d)
    expect(back.reconciliations).toEqual(before.reconciliations)
    expect(back.transactions).toEqual(before.transactions)
  })
  it('schema v2 → v3 upgrade keeps data and adds empty card tables', async () => {
    const name = `card-up-${n++}`
    const v2 = new Dexie(name)
    v2.version(1).stores({ transactions: 'id, occurredAt, type, categoryId, paymentMethodId, [source+externalId]', categories: 'id, type', paymentMethods: 'id', settings: 'key' })
    v2.version(2).stores({ salaryItems: 'id, kind', payslips: 'id, &month, payDate' })
    await v2.open()
    await v2.table('transactions').add({ id: 't1', amount: 5 })
    await v2.table('payslips').add({ id: 'p1', month: '2026-09', payDate: '2026-10-05' })
    v2.close()
    const up = new MoneyDB(name)
    await up.open()
    expect(await up.transactions.get('t1')).toEqual({ id: 't1', amount: 5 })
    expect(await up.payslips.get('p1')).toMatchObject({ month: '2026-09' })
    expect(await up.cardStatements.count()).toBe(0)
    up.close()
  })
})
