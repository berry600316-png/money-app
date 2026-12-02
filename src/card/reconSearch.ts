import type { CardStatement, PaymentMethod, StatementEntry, Transaction } from '../db/types'
import { effectsOf } from '../lib/accounts'
import { addMonthKey } from '../lib/months'
import { fmt } from '../lib/money'
import { dayDiff, merchantSimilarity } from './text'
import { txDate } from './reconcileCommon'
import { candidateForEntry, entryDate } from './reconCandidates'

interface SearchOptions {
  entry: StatementEntry
  query: string
  adjacentMonths: boolean
  paymentMethods: readonly PaymentMethod[]
  excludedIds?: ReadonlySet<string>
  statement?: CardStatement
  includeOtherSources?: boolean
}

export const compareReconTransactionsByDate = (a: Transaction, b: Transaction): number =>
  txDate(a).localeCompare(txDate(b)) || a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id)

/** Manual search is broader than automatic matching; every record in the chosen months remains reachable. */
export function searchReconTransactions(transactions: readonly Transaction[], options: SearchOptions): Transaction[] {
  const { entry, adjacentMonths } = options
  const date = entryDate(entry)
  if (!date) return []
  const accountReview = options.statement?.statementType === 'bank_account'
  const month = accountReview ? options.statement!.statementMonth : date.slice(0, 7)
  const months = new Set(adjacentMonths && accountReview ? [] : adjacentMonths || accountReview
    ? [addMonthKey(month, -1), month, addMonthKey(month, 1)]
    : [month])
  const methods = new Map(options.paymentMethods.map((method) => [method.id, method]))
  const terms = options.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return transactions.filter((tx) => {
    if (options.excludedIds?.has(tx.id)) return false
    const booked = txDate(tx)
    if (months.size && !months.has(booked.slice(0, 7))) return false
    if (accountReview) {
      if (!options.includeOtherSources && !effectsOf(tx, (id) => methods.get(id)).some((effect) => effect.accountId === options.statement!.paymentMethodId)) return false
    } else if (!candidateForEntry(entry, tx, (id) => methods.get(id))) return false
    const searchable = `${tx.merchant} ${tx.amount} ${fmt(tx.amount)} ${booked} ${booked.replaceAll('-', '/')} ${Number(booked.slice(5, 7))}/${Number(booked.slice(8, 10))}`.toLocaleLowerCase()
    return terms.every((term) => searchable.includes(term))
  }).sort((a, b) => accountReview
    ? compareReconTransactionsByDate(a, b)
    : Math.abs(a.amount - Math.abs(entry.amount)) - Math.abs(b.amount - Math.abs(entry.amount))
      || Math.abs(dayDiff(date, txDate(a))) - Math.abs(dayDiff(date, txDate(b)))
      || merchantSimilarity(b.merchant, entry.merchant) - merchantSimilarity(a.merchant, entry.merchant))
}
