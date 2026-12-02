/** A book-led review of one imported statement. This does not change any transaction. */
import type { CardStatement, PaymentMethod, Reconciliation, StatementEntry, Transaction } from '../db/types'
import { chargedTo, effectsOf } from '../lib/accounts'
import { dayDiff, merchantSimilarity, normalizeMerchant, SIMILAR_MERCHANT } from './text'
import { debitRelevant } from './debitReconcile'
import { autoCandidateForEntry, entryDate, inEntryMonth } from './reconCandidates'
import { pairStillValid, txDate } from './reconcileCommon'
import type { Item, ReconcileInput, ReconcileResult } from './reconcile'

export interface LedgerProgress { bookDone: number; bookTotal: number; statementDone: number; statementTotal: number }
export type LedgerResult = ReconcileResult & { progress: LedgerProgress }

const related = (tx: Transaction, st: CardStatement, byId: (id: string) => PaymentMethod | undefined) => st.statementType === 'bank_account'
  ? effectsOf(tx, byId).some((effect) => effect.accountId === st.paymentMethodId)
  : st.statementType === 'debit_card'
  ? debitRelevant(tx, st.paymentMethodId, st.accountId ?? '')
  : (tx.type === 'expense' && chargedTo(tx) === st.paymentMethodId)
    || (tx.type === 'income' && tx.paymentMethodId === st.paymentMethodId)

const closeDate = (entry: StatementEntry, tx: Transaction, carried: ReadonlySet<string>): boolean => {
  const date = entryDate(entry)
  return !!date && (inEntryMonth(entry, tx) || carried.has(tx.id)) && Math.abs(dayDiff(date, txDate(tx))) <= 3
}

const clearlySameMerchant = (a: string, b: string): boolean => {
  const left = normalizeMerchant(a)
  const right = normalizeMerchant(b)
  return !!left && !!right && (left === right || (left.length >= 2 && right.length >= 2 && (left.includes(right) || right.includes(left))))
}

const preferredCandidates = (entry: StatementEntry, options: Transaction[]): Transaction[] => {
  const date = entryDate(entry)
  const sameDay = options.filter((tx) => txDate(tx) === date)
  if (!sameDay.length) return options
  if (sameDay.length === 1) return sameDay
  const named = sameDay.filter((tx) => clearlySameMerchant(entry.merchant, tx.merchant))
  return named.length === 1 ? named : sameDay
}

const matchedOrExplained = (r: Reconciliation, tx: Transaction | undefined) =>
  (r.status === 'matched' || r.status === 'explained') && !pairStillValid(r, tx)

const sameReviewGroup = (a: CardStatement, b: CardStatement) =>
  a.statementType === 'bank_account' && b.statementType === 'bank_account'
    ? a.paymentMethodId === b.paymentMethodId
    : a.statementType !== 'bank_account' && b.statementType !== 'bank_account'

const bankMonthRange = (date: string, month: string) => {
  const year = Number(month.slice(0, 4)), number = Number(month.slice(5, 7))
  const start = new Date(year, number - 2, 1)
  const end = new Date(year, number + 1, 0)
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return date >= ymd(start) && date <= ymd(end)
}

type BankChoice = { entry: StatementEntry; options: Transaction[] }

/** New bank imports: settle unambiguous names first, then align the remaining flows in date order. */
function orderedBankPairs(choices: readonly BankChoice[], month: string): ReconcileResult['autoPairs'] {
  const groups = new Map<string, { entries: StatementEntry[]; books: Map<string, Transaction> }>()
  for (const { entry, options } of choices) {
    const key = String(entry.amount)
    const group = groups.get(key) ?? { entries: [], books: new Map<string, Transaction>() }
    group.entries.push(entry)
    for (const tx of options) if (txDate(tx).slice(0, 7) === month) group.books.set(tx.id, tx)
    groups.set(key, group)
  }
  const pairs: ReconcileResult['autoPairs'] = []
  for (const group of groups.values()) {
    const entries = group.entries.sort((a, b) => a.order - b.order)
    const books = [...group.books.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id))
    const proposals = entries.map((entry) => {
      const date = entryDate(entry)
      const named = date ? books.filter((tx) => txDate(tx) <= date && clearlySameMerchant(entry.merchant, tx.merchant)) : []
      return named.length === 1 ? { entry, tx: named[0] } : null
    }).filter((proposal): proposal is { entry: StatementEntry; tx: Transaction } => proposal !== null)
    const claims = new Map<string, number>()
    for (const { tx } of proposals) claims.set(tx.id, (claims.get(tx.id) ?? 0) + 1)
    const usedEntries = new Set<string>()
    const usedBooks = new Set<string>()
    for (const { entry, tx } of proposals) if (claims.get(tx.id) === 1) {
      pairs.push({ entryId: entry.id, transactionId: tx.id, basis: 'merchant' })
      usedEntries.add(entry.id)
      usedBooks.add(tx.id)
    }
    const remainingEntries = entries.filter((entry) => !usedEntries.has(entry.id))
    const remainingBooks = books.filter((tx) => !usedBooks.has(tx.id))
    for (let i = 0; i < Math.min(remainingEntries.length, remainingBooks.length); i++) {
      const entry = remainingEntries[i]
      const tx = remainingBooks[i]
      // If book timestamps tie, their order cannot be inferred from the ledger.
      if (remainingBooks.some((other, j) => j !== i && other.occurredAt === tx.occurredAt)) break
      const date = entryDate(entry)
      if (!date || txDate(tx) > date) break
      pairs.push({ entryId: entry.id, transactionId: tx.id, basis: 'order' })
    }
  }
  const position = new Map(choices.map(({ entry }, i) => [entry.id, i]))
  return pairs.sort((a, b) => (position.get(a.entryId) ?? 0) - (position.get(b.entryId) ?? 0))
}

export function reconcileLedger(input: ReconcileInput & { paymentMethods: readonly PaymentMethod[]; statements: readonly CardStatement[] }): LedgerResult {
  const { statement: st, transactions, entries, recons } = input
  const mine = recons.filter((r) => r.statementId === st.id)
  const previous = input.statements.filter((s) => s.paymentMethodId === st.paymentMethodId
    && (s.statementType ?? 'credit_card') === (st.statementType ?? 'credit_card')
    && s.accountId === st.accountId && s.statementMonth < st.statementMonth)
    .sort((a, b) => b.statementMonth.localeCompare(a.statementMonth))[0]
  const carried = new Set(recons.filter((r) => r.status === 'deferred' && r.statementId === previous?.id && r.transactionId)
    .map((r) => r.transactionId!))
  const deferredHere = new Set(mine.filter((r) => r.status === 'deferred' && r.transactionId).map((r) => r.transactionId!))
  const txById = new Map(transactions.map((t) => [t.id, t]))
  const statementById = new Map(input.statements.map((s) => [s.id, s]))
  const ownGroup = (r: Reconciliation) => {
    const other = statementById.get(r.statementId)
    return other ? sameReviewGroup(other, st) : st.statementType !== 'bank_account'
  }
  const reserved = new Set(recons.filter((r) => ownGroup(r) && r.status === 'matched' && r.transactionId).map((r) => r.transactionId!))
  const items: Item[] = []
  const pending: StatementEntry[] = []
  for (const entry of [...entries].sort((a, b) => a.order - b.order)) {
    const pair = mine.find((r) => r.entryId === entry.id && r.status === 'matched')
    if (pair) {
      const tx = pair.transactionId ? txById.get(pair.transactionId) : undefined
      const reason = pairStillValid(pair, tx)
      if (reason) items.push({ kind: 'broken', entry, recon: pair, tx: tx ?? null, reason })
      else items.push({ kind: 'matched', entry, tx: tx!, recon: pair, auto: pair.method === 'auto' })
      continue
    }
    const explained = mine.find((r) => r.entryId === entry.id && r.status === 'explained' && !r.transactionId)
    if (explained) items.push({ kind: 'explained_entry', entry, recon: explained })
    else pending.push(entry)
  }

  // Each entry searches its own transaction month. A statement may contain older purchases.
  const available = transactions.filter((tx) => !reserved.has(tx.id))
  const methods = new Map(input.paymentMethods.map((method) => [method.id, method]))
  const byId = (id: string) => methods.get(id)
  const choices = pending.map((entry) => {
    const options = available.filter((tx) => {
      if (tx.amount !== Math.abs(entry.amount)) return false
      if (st.statementType === 'bank_account') {
        const effect = effectsOf(tx, byId).find((e) => e.accountId === st.paymentMethodId)
        return !!effect && Math.sign(effect.delta) === -Math.sign(entry.amount)
          && bankMonthRange(txDate(tx), st.statementMonth)
      }
      return closeDate(entry, tx, carried) && autoCandidateForEntry(entry, tx, byId)
    })
    if (st.statementType === 'bank_account') {
      if (st.bankAutoMatchVersion === 2) return { entry, options, preferred: [], contenders: [] }
      const dated = options.filter((tx) => txDate(tx).slice(0, 7) === st.statementMonth)
      const date = entryDate(entry)
      let preferred: Transaction[] = []
      let contenders: Transaction[] = []
      if (date && dated.length) {
        const closest = Math.min(...dated.map((tx) => Math.abs(dayDiff(date, txDate(tx)))))
        contenders = dated.filter((tx) => Math.abs(dayDiff(date, txDate(tx))) === closest)
        if (contenders.length === 1) preferred = contenders
      }
      return { entry, options, preferred, contenders }
    }
    const preferred = preferredCandidates(entry, options)
    return { entry, options: preferred, preferred, contenders: preferred }
  })
  const claimed = new Map<string, number>()
  for (const choice of choices) for (const option of choice.contenders)
    claimed.set(option.id, (claimed.get(option.id) ?? 0) + 1)
  const autoPairs: ReconcileResult['autoPairs'] = []
  const taken = new Set<string>()
  if (st.statementType === 'bank_account' && st.bankAutoMatchVersion === 2) {
    for (const pair of orderedBankPairs(choices, st.statementMonth)) {
      autoPairs.push(pair)
      taken.add(pair.transactionId)
      const choice = choices.find(({ entry }) => entry.id === pair.entryId)!
      const tx = available.find((candidate) => candidate.id === pair.transactionId)!
      items.push({ kind: 'matched', entry: choice.entry, tx, recon: null, auto: true })
    }
  }
  for (const { entry, preferred } of choices) if (preferred.length === 1 && claimed.get(preferred[0].id) === 1) {
    const tx = preferred[0]
    autoPairs.push({ entryId: entry.id, transactionId: tx.id })
    taken.add(tx.id)
    items.push({ kind: 'matched', entry, tx, recon: null, auto: true })
  }
  for (const { entry, options } of choices) {
    if (autoPairs.some((p) => p.entryId === entry.id)) continue
    const open = options.filter((tx) => !taken.has(tx.id))
    if (open.length) {
      items.push({ kind: 'ambiguous', entry, candidates: open })
      continue
    }
    const near = available.filter((tx) => !taken.has(tx.id) && closeDate(entry, tx, carried) && autoCandidateForEntry(entry, tx, byId)
      && merchantSimilarity(entry.merchant, tx.merchant) >= SIMILAR_MERCHANT
      && Math.abs(tx.amount - Math.abs(entry.amount)) <= Math.max(10, Math.abs(entry.amount) * 0.1))
    if (near.length === 1) items.push({ kind: 'amount_diff', entry, tx: near[0], diff: Math.abs(entry.amount) - near[0].amount })
    else if (near.length > 1) items.push({ kind: 'ambiguous', entry, candidates: near })
    else if (entry.kind === 'purchase' || st.statementType === 'debit_card' || st.statementType === 'bank_account') items.push({ kind: 'bank_only', entry })
    else items.push({ kind: 'special', entry })
  }

  const book = transactions.filter((tx) => related(tx, st, byId) && txDate(tx).slice(0, 7) === st.statementMonth)
  const reviewBooks = transactions.filter((tx) => related(tx, st, byId) && (txDate(tx).slice(0, 7) === st.statementMonth || carried.has(tx.id) || deferredHere.has(tx.id)))
  const activeBook = book.filter((tx) => !deferredHere.has(tx.id))
  const bookDone = activeBook.filter((tx) => taken.has(tx.id) || recons.some((r) => ownGroup(r) && r.transactionId === tx.id && matchedOrExplained(r, tx))).length
  const bookRelevant = reviewBooks.filter((tx) => !reserved.has(tx.id) && !taken.has(tx.id)
    && !recons.some((r) => ownGroup(r) && r.statementId !== st.id && r.transactionId === tx.id && r.status === 'explained' && !pairStillValid(r, tx)))
  const inDoubt = new Set<string>()
  for (const item of items) {
    if (item.kind === 'ambiguous') item.candidates.forEach((t) => inDoubt.add(t.id))
    else if (item.kind === 'amount_diff' || item.kind === 'broken') if (item.tx) inDoubt.add(item.tx.id)
  }
  for (const tx of bookRelevant) {
    const decision = mine.find((r) => r.transactionId === tx.id && !r.entryId)
    if (decision?.status === 'explained') {
      const reason = pairStillValid(decision, tx)
      if (reason) items.push({ kind: 'broken_explanation', tx, recon: decision, reason })
      else items.push({ kind: 'explained_tx', tx, recon: decision })
    } else if (decision?.status === 'deferred') items.push({ kind: 'pending_next', tx, why: 'deferred', recon: decision })
    else if (!inDoubt.has(tx.id)) items.push({ kind: 'book_only', tx })
  }
  const count = (kind: Item['kind']) => items.filter((item) => item.kind === kind).length
  const statementDone = count('matched') + count('explained_entry')
  return {
    items, autoPairs, payments: [], periodKnown: true,
    progress: { bookDone, bookTotal: activeBook.length, statementDone, statementTotal: entries.length },
    summary: { entries: entries.length, matched: statementDone, bankOnly: count('bank_only'), bookOnly: count('book_only'),
      needsReview: count('ambiguous') + count('amount_diff') + count('special') + count('broken') + count('broken_explanation'), pendingNext: count('pending_next') },
  }
}
