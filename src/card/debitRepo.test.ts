import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MoneyDB } from '../db/db'
import { buildBackup, parseBackup } from '../backup/format'
import { readAllData } from '../backup/store'
import { addPaymentMethod, addTransaction, updateTransaction } from '../db/repo'
import { explain, matchManually, recordFromEntry, recordTransferFromEntry, saveAutoPairs, saveStatement } from './cardRepo'
import { reconcile } from './reconcile'

let d: MoneyDB
let sequence = 0
const now = new Date(2026, 9, 20, 12)

beforeEach(async () => { d = new MoneyDB(`debit-repo-${sequence++}`); await d.open() })
afterEach(() => d.close())

async function setup() {
  const bank = await addPaymentMethod({ name: '台新銀行', type: 'bank' }, d, now)
  const other = await addPaymentMethod({ name: '另一帳戶', type: 'bank' }, d, now)
  const card = await addPaymentMethod({ name: '台新金融卡', type: 'debit_card', payFromId: bank.id }, d, now)
  const st = await saveStatement({ paymentMethodId: card.id, statementType: 'debit_card', accountId: bank.id,
    bank: '台新', statementMonth: '2026-10', periodStart: '2026-10-01', periodEnd: '2026-10-31', dueDate: null,
    fileHash: 'debit-pdf', fileName: 'statement.pdf', adapter: 'taishin-debit-v1', confirmed: true,
    entries: [
      { txDate: '2026-10-01', postDate: '2026-10-01', merchant: '購物', amount: 200, kind: 'purchase', currency: 'TWD', foreign: null, reference: null, evidence: 'both', raw: '', },
      { txDate: '2026-10-02', postDate: '2026-10-02', merchant: '退費', amount: -80, kind: 'refund', currency: 'TWD', foreign: null, reference: null, evidence: 'both', raw: '', },
      { txDate: '2026-10-03', postDate: '2026-10-03', merchant: '轉帳', amount: 100, kind: 'transfer_out', currency: 'TWD', foreign: null, reference: null, evidence: 'account', raw: '', },
      { txDate: '2026-10-04', postDate: '2026-10-04', merchant: '提款', amount: 500, kind: 'withdrawal', currency: 'TWD', foreign: null, reference: null, evidence: 'account', raw: '', },
      { txDate: '2026-10-05', postDate: '2026-10-05', merchant: '自有帳戶匯入', amount: -75, kind: 'deposit', currency: 'TWD', foreign: null, reference: null, evidence: 'account', raw: '', },
    ],
  }, {}, d, now)
  const entries = await d.statementEntries.where('statementId').equals(st.id).sortBy('order')
  const run = async () => reconcile({ statement: st, entries, transactions: await d.transactions.toArray(), recons: await d.reconciliations.toArray() })
  return { bank, other, card, st, entries, run }
}

describe('debit reconciliation decisions', () => {
  it('saves two accounts from one PDF atomically and lets an internal transfer match both account pages', async () => {
    const { bank, other } = await setup()
    const base = { statementType: 'bank_account' as const, bank: '台新', statementMonth: '2026-10',
      periodStart: '2026-10-01', periodEnd: '2026-10-31', dueDate: null, fileName: 'all-accounts.pdf',
      adapter: 'taishin-account-v1', confirmed: false }
    const out = { txDate: '2026-10-05', postDate: null, merchant: '轉出', amount: 100, kind: 'transfer_out' as const,
      currency: 'TWD', foreign: null, reference: null, raw: '' }
    let first = '', second = ''
    await d.transaction('rw', [d.cardStatements, d.statementEntries, d.reconciliations, d.importBatches, d.paymentMethods], async () => {
      first = (await saveStatement({ ...base, paymentMethodId: bank.id, fileHash: 'shared-file:bank', entries: [out] }, {}, d, now)).id
      second = (await saveStatement({ ...base, paymentMethodId: other.id, fileHash: 'shared-file:other', entries: [{ ...out, amount: -100, kind: 'deposit' }] }, {}, d, now)).id
    })
    const tx = await addTransaction({ type: 'transfer', amount: 100, merchant: '', categoryId: '',
      paymentMethodId: bank.id, toAccountId: other.id, date: '2026-10-05', note: '' }, d, now)
    const firstEntry = (await d.statementEntries.where('statementId').equals(first).first())!
    const secondEntry = (await d.statementEntries.where('statementId').equals(second).first())!
    await matchManually(first, firstEntry.id, tx.id, '', d, now)
    await matchManually(second, secondEntry.id, tx.id, '', d, now)
    expect((await d.reconciliations.where('transactionId').equals(tx.id).toArray()).filter((r) => r.status === 'matched')).toHaveLength(2)
  })

  it('keeps the debit-card and bank-account PDFs independent in the same month', async () => {
    const { bank, card, st: debit, entries } = await setup()
    const input = { paymentMethodId: bank.id, statementType: 'bank_account' as const,
      bank: '台新', statementMonth: '2026-10', periodStart: '2026-10-01', periodEnd: '2026-10-31', dueDate: null,
      fileHash: 'account-pdf', fileName: 'comprehensive.pdf', adapter: 'taishin-account-v1', confirmed: false,
      entries: [{ txDate: '2026-10-12', postDate: null, merchant: '刷卡消費 連加', amount: 200,
        kind: 'purchase' as const, currency: 'TWD', foreign: null, reference: null, raw: '帳戶流水' }],
    }
    const account = await saveStatement(input, {}, d, now)
    expect((await d.cardStatements.toArray()).map((s) => s.statementType).sort()).toEqual(['bank_account', 'debit_card'])
    expect(parseBackup(JSON.stringify(buildBackup(await readAllData(d), now))).cardStatements.map((s) => s.statementType).sort())
      .toEqual(['bank_account', 'debit_card'])
    const tx = await addTransaction({ type: 'expense', amount: 200, merchant: '購物', categoryId: 'food',
      paymentMethodId: card.id, sourceAccountId: bank.id, date: '2026-10-01', note: '' }, d, now)
    await matchManually(debit.id, entries[0].id, tx.id, '', d, now)
    const accountEntry = (await d.statementEntries.where('statementId').equals(account.id).first())!
    await matchManually(account.id, accountEntry.id, tx.id, '', d, now)
    expect((await d.reconciliations.where('transactionId').equals(tx.id).toArray()).filter((r) => r.status === 'matched')).toHaveLength(2)
    await saveStatement({ ...input, fileHash: 'account-pdf-v2' }, { replaceId: account.id }, d, now)
    expect(await d.cardStatements.get(debit.id)).toBeDefined()
    expect((await d.cardStatements.toArray()).filter((s) => s.statementType === 'bank_account')).toHaveLength(1)
    expect((await d.reconciliations.where('transactionId').equals(tx.id).toArray()).map((r) => r.statementId)).toEqual([debit.id])
  })

  it('upgrades an existing database without old reconciliation marks or deleted book transactions', async () => {
    const name = `debit-migrate-${sequence++}`
    const old = new Dexie(name)
    old.version(11).stores({
      transactions: 'id, occurredAt, type, categoryId, paymentMethodId, toAccountId, sourceAccountId, feeOf, [source+externalId]',
      categories: 'id, type', paymentMethods: 'id', settings: 'key', salaryItems: 'id, kind', payslips: 'id, &month, payDate',
      importedNotifications: 'id, &captureId, batchId, transactionId', importBatches: 'id, createdAt',
      cardStatements: 'id, paymentMethodId, &fileHash, statementMonth', statementEntries: 'id, statementId',
      reconciliations: 'id, statementId, entryId, transactionId', monthlyPlans: 'month', planTemplates: 'id',
      plannedExpenses: 'id, month, &[month+templateId], transactionId', adjustments: 'id, accountId, occurredAt',
    })
    await old.open()
    await old.table('transactions').add({ id: 'old-tx', type: 'expense', amount: 20 })
    await old.table('cardStatements').add({ id: 'old-st', paymentMethodId: 'old-card', fileHash: 'old-file', statementMonth: '2026-09', parseStatus: 'confirmed' })
    await old.table('reconciliations').add({ id: 'old-mark', statementId: 'old-st', entryId: 'old-entry', transactionId: 'old-tx', status: 'matched' })
    old.close()
    const upgraded = new MoneyDB(name)
    await upgraded.open()
    expect((await upgraded.cardStatements.get('old-st'))?.parseStatus).toBe('needs_reimport')
    expect(await upgraded.reconciliations.count()).toBe(0)
    expect((await upgraded.transactions.get('old-tx'))?.amount).toBe(20)
    upgraded.close()
  })
  it('records refund income and bank transfer without creating an expense for withdrawal', async () => {
    const { bank, other, card, st, entries, run } = await setup()
    const purchase = await recordFromEntry(st.id, entries[0].id, 'food', d, now)
    expect(purchase).toMatchObject({ type: 'expense', amount: 200, paymentMethodId: card.id, sourceAccountId: bank.id })
    const refund = await recordFromEntry(st.id, entries[1].id, 'salary', d, now)
    expect(refund).toMatchObject({ type: 'income', amount: 80, paymentMethodId: bank.id })
    const transfer = await recordTransferFromEntry(st.id, entries[2].id, other.id, d, now)
    expect(transfer).toMatchObject({ type: 'transfer', amount: 100, paymentMethodId: bank.id, toAccountId: other.id })
    const incoming = await recordTransferFromEntry(st.id, entries[4].id, other.id, d, now)
    expect(incoming).toMatchObject({ type: 'transfer', amount: 75, paymentMethodId: other.id, toAccountId: bank.id })
    await expect(recordFromEntry(st.id, entries[3].id, 'food', d, now)).rejects.toThrow('提款')
    expect((await run()).items.filter((item) => item.kind === 'matched')).toHaveLength(4)
  })
  it('rejects an auto pair computed before the book amount was edited', async () => {
    const { bank, card, st, entries, run } = await setup()
    const tx = await addTransaction({ type: 'expense', amount: 200, merchant: '購物', categoryId: 'food',
      paymentMethodId: card.id, sourceAccountId: bank.id, date: '2026-10-01', note: '' }, d, now)
    const proposed = (await run()).autoPairs
    expect(proposed).toEqual([{ entryId: entries[0].id, transactionId: tx.id }])
    await updateTransaction(tx.id, { type: 'expense', amount: 201, merchant: '購物', categoryId: 'food',
      paymentMethodId: card.id, sourceAccountId: bank.id, date: '2026-10-01', note: '' }, d, now)
    expect(await saveAutoPairs(st.id, proposed, d, now)).toBe(0)
    expect(await d.reconciliations.count()).toBe(0)
  })

  it('requires a reason for manual confirmation and removes the check after editing a book record', async () => {
    const { bank, card, st, entries, run } = await setup()
    const tx = await addTransaction({ type: 'expense', amount: 200, merchant: '購物', categoryId: 'food', paymentMethodId: card.id, sourceAccountId: bank.id, date: '2026-10-01', note: '' }, d, now)
    await matchManually(st.id, entries[0].id, tx.id, '', d, now)
    expect((await run()).items[0].kind).toBe('matched')
    await updateTransaction(tx.id, { type: 'expense', amount: 201, merchant: '購物', categoryId: 'food', paymentMethodId: card.id, sourceAccountId: bank.id, date: '2026-10-01', note: '' }, d, now)
    expect((await run()).items[0].kind).toBe('broken')
    await expect(explain(st.id, { entryId: entries[3].id }, '', d, now)).rejects.toThrow('原因')
    await explain(st.id, { entryId: entries[3].id }, '提款後付現', d, now)
    expect((await run()).items.find((item) => 'entry' in item && item.entry.id === entries[3].id)?.kind).toBe('explained_entry')
    const income = await addTransaction({ type: 'income', amount: 50, merchant: '現金回補', categoryId: 'salary', paymentMethodId: bank.id, date: '2026-10-05', note: '' }, d, now)
    await explain(st.id, { transactionId: income.id }, '已核實現金回補', d, now)
    expect((await run()).items.find((item) => 'tx' in item && item.tx?.id === income.id)?.kind).toBe('explained_tx')
  })
})
