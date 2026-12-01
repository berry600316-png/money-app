import { useLiveQuery } from 'dexie-react-hooks'
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { db } from '../db/db'
import type { Reconciliation, Transaction } from '../db/types'
import { pairStillValid } from '../card/reconcileCommon'
import { Icon } from './Icon'

const Ctx = createContext<Map<string, Reconciliation[]>>(new Map())

/** Transactions paired with a statement entry, with the values they were paired at (D-92, D-93). */
export function ReconProvider({ children }: { children: ReactNode }) {
  const recons = useLiveQuery(() => db.reconciliations.toArray(), [])
  const map = useMemo(() => {
    const m = new Map<string, Reconciliation[]>()
    for (const r of recons ?? []) if ((r.status === 'matched' || r.status === 'explained') && r.transactionId && r.snapshot)
      m.set(r.transactionId, [...(m.get(r.transactionId) ?? []), r])
    return m
  }, [recons])
  return <Ctx.Provider value={map}>{children}</Ctx.Provider>
}

/** True only while the pair still matches the record as it is now; no mark otherwise (no statement ≠ problem). */
export function useIsReconciled(tx: Transaction): boolean {
  return reconciledByAny(tx, useContext(Ctx).get(tx.id) ?? [])
}

export const reconciledByAny = (tx: Transaction, decisions: readonly Reconciliation[]) =>
  decisions.some((recon) => (recon.status === 'matched' || recon.status === 'explained') && !pairStillValid(recon, tx))

/** Reuse the same mark in account flows and ordinary transaction lists. */
export function ReconCheck({ tx }: { tx: Transaction }) {
  return useIsReconciled(tx) ? <span className="tx-ok" aria-label="已和銀行帳單核對"><Icon name="check" /></span> : null
}
