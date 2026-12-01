import { expect, it } from 'vitest'
import type { Reconciliation, Transaction } from '../db/types'
import { reconciledByAny } from './reconContext'

it('keeps one valid statement check when the other failed, then removes it after the book changes', () => {
  const tx = { id: 'book', type: 'expense', amount: 100, merchant: '商家', paymentMethodId: 'debit',
    occurredAt: new Date('2026-10-05T12:00:00+08:00').toISOString() } as Transaction
  const valid = { status: 'matched', snapshot: { type: 'expense', amount: 100, merchant: '商家', date: '2026-10-05', paymentMethodId: 'debit' } } as Reconciliation
  const invalid = { ...valid, snapshot: { ...valid.snapshot!, amount: 200 } }
  expect(reconciledByAny(tx, [valid, invalid])).toBe(true)
  expect(reconciledByAny({ ...tx, merchant: '改名' }, [valid, invalid])).toBe(false)
  expect(reconciledByAny({ ...tx, type: 'income' }, [valid, invalid])).toBe(false)
})
