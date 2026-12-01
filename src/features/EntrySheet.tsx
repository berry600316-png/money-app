import { useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { pairStillValid } from '../card/reconcile'
import { debitRelevant } from '../card/debitReconcile'
import { db } from '../db/db'
import { DEFAULT_CATEGORY_ID, DEFAULT_PAYMENT_METHOD_ID, SALARY_CATEGORY_ID } from '../db/defaults'
import { useBalances, useSetting } from '../db/hooks'
import {
  addTransaction,
  deleteEntry,
  LAST_KEYS,
  lastMerchantPayment,
  manualMerchantPaymentHistory,
  MERCHANT_MAX,
  MoneyError,
  NOTE_MAX,
  recentMerchants,
  restoreTransaction,
  transferFee,
  updateTransaction,
  type TxInput,
} from '../db/repo'
import type { CategoryType, PaymentMethod, TimeSource, Transaction, TxType } from '../db/types'
import { defaultPay, describePay, effectsOf, isAsset, isCard, isMethod, payGroups, payKey, type PayOption } from '../lib/accounts'
import { dayLabel, fromYmd, timeLabel, toYmd } from '../lib/dates'
import { addMonthKey } from '../lib/months'
import { initialMealTimeState, transitionMealTime, type MealTimeState } from '../lib/mealTime'
import { applyKey, fmt } from '../lib/money'
import { requestPersistentStorage } from '../pwa/pwa'
import { BottomSheet } from '../ui/BottomSheet'
import { Icon } from '../ui/Icon'
import { useRefData } from '../ui/refData'
import { Seg } from '../ui/Seg'
import { useToast } from '../ui/Toast'
import { useCloseGuard, useDirtyCheck, useDiscardAsking } from '../ui/discard'
import { AccountPicker, allowedIn, PayPicker, type PickRole } from './accounts/AccountPicker'

interface Draft {
  type: TxType
  amount: string
  categoryId: string
  /** Expense: account or way to pay. Income: the account it went into. Transfer: the source account. */
  paymentMethodId: string
  /** Expense paid with 轉帳 / a 行動支付 bound to an account: the account the money left (D-120, D-125). */
  sourceAccountId: string
  /** Expense paid with a 行動支付 bound to a card: the card charged (D-125). */
  cardId: string
  /** Transfer: the destination account (a card = paying its bill, D-119). */
  toAccountId: string
  /** Transfer fee digits (D-121). */
  fee: string
  showFee: boolean
  fundingOpen: boolean
  funding: { month: string; amount: string; earnedAmount?: number }[]
  date: string
  /** "HH:MM" (D-99). */
  time: string
  /** D-100: shown next to the time until the user changes it. */
  timeSource?: TimeSource
  /** New-entry-only cash food time behavior; never written to the transaction. */
  mealTime: MealTimeState
  merchant: string
  note: string
  showNote: boolean
}

/** Everything the user can change; the snapshot taken on open is compared with it (D-101). */
const fieldsOf = (d: Draft) =>
  JSON.stringify([
    d.type,
    d.amount,
    d.type === 'transfer' ? '' : d.categoryId,
    d.paymentMethodId,
    d.type === 'expense' ? [d.sourceAccountId, d.cardId] : '',
    d.type === 'transfer' ? [d.toAccountId, d.fee] : '',
    d.fundingOpen ? d.funding : '',
    d.date,
    d.time,
    d.type === 'transfer' ? '' : d.merchant.trim(),
    d.note.trim(),
  ])

export interface EntryPrefill {
  /** D-115: a new entry on this day; the time defaults to the current clock time. */
  date?: string
  amount?: number
  merchant?: string
  categoryId?: string
  paymentMethodId?: string
  sourceAccountId?: string
  /** D-123: start as a transfer (互轉 / 繳卡費) between these accounts. */
  type?: TxType
  fromAccountId?: string
  toAccountId?: string
}

const KIND_OPTIONS = [
  { value: 'expense', label: '支出' },
  { value: 'income', label: '收入' },
  { value: 'transfer', label: '互轉' },
] as const

const KEYS: { k: string; label?: string; cls?: string }[] = [
  { k: '1' }, { k: '2' }, { k: '3' }, { k: 'back', cls: 'fn' },
  { k: '4' }, { k: '5' }, { k: '6' }, { k: 'clear', label: '清除', cls: 'fn' },
  { k: '7' }, { k: '8' }, { k: '9' },
  { k: '00' }, { k: '0', cls: 'zero' },
]

const payIcon = (p: PaymentMethod) => (isCard(p) || p.type === 'debit_card' ? 'card' : p.type === 'bank' ? 'bank' : isMethod(p) ? 'out' : 'wallet')

export function EntrySheet({
  open,
  editId,
  onClose,
  onUsePayslip,
  prefill,
  banner,
  saveNew,
}: {
  open: boolean
  editId: string | null
  onClose: () => void
  onUsePayslip: () => void
  /** New entry pre-filled from elsewhere (D-109: a planned expense; D-123: a transfer or bill payment). */
  prefill?: EntryPrefill | null
  /** One line shown above the amount (D-109). */
  banner?: string | null
  /** Replaces the plain "add" save for a new entry (D-109: add + link in one transaction). */
  saveNew?: ((input: TxInput) => Promise<string | void>) | null
}) {
  const ref = useRefData()
  const reconDetail = useLiveQuery(async () => {
    if (!editId) return null
    const [tx, decisions, statements] = await Promise.all([db.transactions.get(editId), db.reconciliations.where('transactionId').equals(editId).toArray(), db.cardStatements.toArray()])
    if (!tx) return null
    const byId = new Map(ref.payments.map((method) => [method.id, method]))
    const bookMonth = toYmd(new Date(tx.occurredAt)).slice(0, 7)
    const details = statements.filter((statement) => {
      const nearby = bookMonth >= addMonthKey(statement.statementMonth, -1) && bookMonth <= addMonthKey(statement.statementMonth, 1)
      if (statement.statementType === 'bank_account')
        return decisions.some((decision) => decision.statementId === statement.id)
          || (nearby && effectsOf(tx, (id) => byId.get(id)).some((effect) => effect.accountId === statement.paymentMethodId))
      if (statement.statementType === 'debit_card')
        return decisions.some((decision) => decision.statementId === statement.id)
          || (nearby && debitRelevant(tx, statement.paymentMethodId, statement.accountId ?? ''))
      return decisions.some((decision) => decision.statementId === statement.id)
    }).map((statement) => {
      const recon = decisions.find((decision) => decision.statementId === statement.id && (decision.status === 'matched' || decision.status === 'explained'))
      const valid = !!recon && !pairStillValid(recon, tx)
      return { key: statement.id, label: `${statement.statementType === 'bank_account' ? '綜合帳單' : statement.statementType === 'debit_card' ? '金融卡帳單' : '信用卡帳單'} ${statement.statementMonth}`,
        summary: valid ? recon!.status === 'explained' ? '人工確認' : recon!.method === 'auto' ? '自動配對' : recon!.method === 'created' ? '補記並配對' : '人工配對' : '尚未核對',
        evidence: valid ? recon!.note : '' }
    })
    if (details.some((item) => item.label.startsWith('金融卡帳單')) && !details.some((item) => item.label.startsWith('綜合帳單')))
      details.push({ key: 'bank-unimported', label: '綜合帳單', summary: '尚未匯入', evidence: '' })
    return details.length ? details : null
  }, [editId, ref.payments])
  const [showReconEvidence, setShowReconEvidence] = useState(false)
  useEffect(() => setShowReconEvidence(false), [editId])
  const toast = useToast()
  const balances = useBalances()
  const lastPay = useSetting<string>(LAST_KEYS.expense, DEFAULT_PAYMENT_METHOD_ID)
  const lastInto = useSetting<string>(LAST_KEYS.income, '')
  const lastSource = useSetting<string>(LAST_KEYS.source, '')
  const lastFrom = useSetting<string>(LAST_KEYS.from, '')
  const lastTo = useSetting<string>(LAST_KEYS.to, '')
  /** Q109 B: the card each 行動支付 used last time. */
  const walletCards = useSetting<Record<string, string>>(LAST_KEYS.walletCards, {})
  const [draft, setDraft] = useState<Draft | null>(null)
  const [feeRecord, setFeeRecord] = useState(false)
  const [saving, setSaving] = useState(false)
  const [typing, setTyping] = useState(false)
  const [pick, setPick] = useState<PickRole | 'pay' | null>(null)
  const [merchantFocused, setMerchantFocused] = useState(false)
  const [suggestions, setSuggestions] = useState<{ merchant: string; categoryId: string }[]>([])
  const [merchantResolving, setMerchantResolving] = useState(false)
  const paymentLocked = useRef(false)
  const merchantHistory = useRef<Promise<Transaction[]> | null>(null)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const amtRef = useRef<HTMLSpanElement | null>(null)
  const amtWrapRef = useRef<HTMLDivElement | null>(null)
  const merchantRef = useRef<HTMLInputElement | null>(null)
  const noteRef = useRef<HTMLInputElement | null>(null)
  const feeRef = useRef<HTMLInputElement | null>(null)
  const fundingRef = useRef<HTMLElement | null>(null)
  const opened = useRef('')
  /** The stored date/time and its marker: the marker stays only while both are unchanged (D-100). */
  const openedAt = useRef<{ date: string; time: string; timeSource?: TimeSource }>({ date: '', time: '' })
  const guard = useCloseGuard('entry')
  // D-125: ways to pay, grouped under the account each one draws on.
  const groups = useMemo(() => payGroups(ref.payments), [ref.payments])
  useDirtyCheck('entry', open, () => !!draft && !saving && fieldsOf(draft) !== opened.current)
  const requestClose = () => guard(onClose)
  const asking = useDiscardAsking()

  const activeCategory = (type: CategoryType, preferred: string) => {
    const ok = ref.categories.find((c) => c.id === preferred && c.type === type && c.isActive)
    return ok ? ok.id : (ref.categories.find((c) => c.type === type && c.isActive)?.id ?? '')
  }
  /** An expense starts with the way to pay last used (D-20), with its account (D-125). */
  const payFields = (methodId: string) => {
    const o = defaultPay(groups, methodId, lastSource, walletCards?.[methodId])
    return { paymentMethodId: o?.paymentMethodId ?? '', sourceAccountId: o?.sourceAccountId ?? '', cardId: o?.cardId ?? '' }
  }
  const isMealCash = (dr: Draft) => dr.type === 'expense' && dr.categoryId === 'food' && ref.payment(dr.paymentMethodId)?.type === 'cash'
  const withMealTime = (dr: Draft, changes: Partial<Draft>, clock: string): Draft => {
    const next = { ...dr, ...changes }
    const selected = transitionMealTime(next.time, dr.mealTime, isMealCash(next), clock, !editId)
    return { ...next, time: selected.time, mealTime: selected.state, ...(selected.time !== next.time ? { timeSource: undefined } : {}) }
  }
  /** The first of `preferred` allowed in `role`, else the first allowed account (D-120: remembered per role). */
  const pickFor = (role: PickRole, preferred: (string | undefined)[], exclude?: string) => {
    for (const id of preferred) {
      const p = id ? ref.payments.find((x) => x.id === id) : undefined
      if (p && p.isActive && allowedIn(role, p, exclude)) return p.id
    }
    // Nothing remembered yet: money usually moves from (or into) a bank account first.
    const ok = ref.payments.filter((p) => p.isActive && allowedIn(role, p, exclude))
    return (ok.find((p) => p.type === 'bank') ?? ok[0])?.id ?? ''
  }

  // Build a fresh draft every time the sheet opens.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    keyed.current = false
    setSaving(false)
    setTyping(false)
    setPick(null)
    setSuggestions([])
    setMerchantResolving(false)
    paymentLocked.current = !!editId || !!prefill?.paymentMethodId
    merchantHistory.current = editId ? null : manualMerchantPaymentHistory().catch(() => [])
    setFeeRecord(false)
    const start = (dr: Draft, clock = new Date()) => {
      const selected = transitionMealTime(dr.time, dr.mealTime, isMealCash(dr), timeLabel(clock), !editId)
      const ready = { ...dr, time: selected.time, mealTime: selected.state }
      opened.current = fieldsOf(ready)
      openedAt.current = { date: ready.date, time: ready.time, timeSource: ready.timeSource }
      setDraft(ready)
    }
    if (editId) {
      // Clear first so a quick tap on save can never write the previous draft into this record.
      setDraft(null)
      Promise.all([db.transactions.get(editId), transferFee(editId)]).then(([t, fee]) => {
        if (cancelled) return
        if (!t) {
          toast('這筆紀錄已不存在', { kind: 'error' })
          onClose()
          return
        }
        const at = new Date(t.occurredAt)
        setFeeRecord(!!t.feeOf)
        start({
          type: t.type,
          amount: String(t.amount),
          categoryId: t.categoryId,
          paymentMethodId: t.paymentMethodId,
          sourceAccountId: t.sourceAccountId ?? '',
          cardId: t.cardId ?? '',
          toAccountId: t.toAccountId ?? '',
          fee: fee ? String(fee) : '',
          showFee: fee > 0,
          fundingOpen: !!t.funding?.length && !t.feeOf,
          funding: t.funding?.map((a) => ({ month: a.month, amount: String(a.amount), earnedAmount: a.earnedAmount })) ?? [],
          date: toYmd(at),
          time: timeLabel(at),
          timeSource: t.timeSource,
          mealTime: initialMealTimeState(),
          merchant: t.merchant,
          note: t.note,
          showNote: !!t.note,
        })
      }, () => {
        if (cancelled) return
        toast('讀取這筆紀錄失敗，請再試一次', { kind: 'error' })
        onClose()
      })
    } else {
      const now = new Date()
      const type: TxType = prefill?.type ?? 'expense'
      const from = pickFor('from', [prefill?.fromAccountId, lastFrom], type === 'transfer' ? prefill?.toAccountId : undefined)
      const to = pickFor('to', [prefill?.toAccountId, lastTo], from)
      start({
        type,
        amount: prefill?.amount ? String(prefill.amount) : '',
        categoryId: type === 'transfer' ? '' : activeCategory(type, prefill?.categoryId ?? DEFAULT_CATEGORY_ID[type]),
        ...payFields(prefill?.paymentMethodId ?? lastPay),
        ...(type === 'expense' && prefill?.sourceAccountId ? { sourceAccountId: prefill.sourceAccountId } : {}),
        ...(type === 'transfer' ? { paymentMethodId: from } : type === 'income' ? { paymentMethodId: pickFor('into', [prefill?.paymentMethodId, lastInto]) } : {}),
        toAccountId: to,
        fee: '',
        showFee: false,
        fundingOpen: false,
        funding: [],
        // A day chosen on the calendar (never later than today), at the current clock time (D-115).
        date: prefill?.date && prefill.date <= toYmd(now) ? prefill.date : toYmd(now),
        time: timeLabel(now),
        mealTime: initialMealTimeState(),
        merchant: prefill?.merchant ?? '',
        note: '',
        showNote: false,
      }, now)
      if (type === 'expense' && prefill?.merchant?.trim() && !paymentLocked.current) setMerchantResolving(true)
    }
    return () => {
      cancelled = true
    }
    // Only when the sheet opens or switches record; reference data is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editId])

  // D-23: recent merchants while typing in the merchant field.
  useEffect(() => {
    if (!draft || draft.type === 'transfer' || !merchantFocused || !draft.merchant.trim()) {
      setSuggestions([])
      return
    }
    let stale = false
    const t = window.setTimeout(() => {
      recentMerchants(draft.merchant, draft.type).then(
        (s) => !stale && setSuggestions(s),
        () => !stale && setSuggestions([]),
      )
    }, 120)
    return () => {
      stale = true
      window.clearTimeout(t)
    }
  }, [draft?.merchant, draft?.type, merchantFocused]) // eslint-disable-line react-hooks/exhaustive-deps

  // A merchant changes only the new expense draft. The chosen combination must still exist in the picker.
  useEffect(() => {
    if (!open || !draft || draft.type !== 'expense' || editId || paymentLocked.current) {
      setMerchantResolving(false)
      return
    }
    let stale = false
    const merchant = draft.merchant
    const history = merchantHistory.current
    const timer = window.setTimeout(() => {
      history?.then((entries) => {
        if (stale || paymentLocked.current) return
        const choice = lastMerchantPayment(merchant, entries)
        const option = choice ? groups.flatMap((g) => g.options).find((o) => o.key === payKey(choice)) : undefined
        const fallback = defaultPay(groups, lastPay, lastSource, walletCards?.[lastPay])
        const next = option ?? fallback
        setDraft((d) => {
          if (!d || d.type !== 'expense' || d.merchant !== merchant || paymentLocked.current || !next) return d
          const current = payKey({ paymentMethodId: d.paymentMethodId, sourceAccountId: d.sourceAccountId || undefined, cardId: d.cardId || undefined })
          return current === next.key ? d : withMealTime(d, {
            paymentMethodId: next.paymentMethodId,
            sourceAccountId: next.sourceAccountId ?? '',
            cardId: next.cardId ?? '',
            funding: d.funding.map(({ month, amount }) => ({ month, amount })),
          }, timeLabel(new Date()))
        })
        setMerchantResolving(false)
      }, () => { if (!stale) setMerchantResolving(false) })
    }, merchant ? 200 : 0)
    return () => { stale = true; window.clearTimeout(timer) }
    // Only a new merchant or entry kind starts a lookup; payment changes do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editId, draft?.merchant, draft?.type])

  const amount = draft ? parseInt(draft.amount || '0', 10) : 0
  const fee = draft ? parseInt(draft.fee || '0', 10) : 0

  const chips = useMemo(() => {
    if (!draft || draft.type === 'transfer') return []
    return ref.categories.filter((c) => c.type === draft.type && (c.isActive || c.id === draft.categoryId))
  }, [ref.categories, draft])

  const patch = (p: Partial<Draft>) => {
    const clock = timeLabel(new Date())
    setDraft((d) => (d ? withMealTime(d, p, clock) : d))
  }

  /** Switching kind starts each kind where the last entry of that kind did (D-120). */
  const switchType = (type: TxType) => {
    if (!draft || type === draft.type) return
    paymentLocked.current = false
    setMerchantResolving(type === 'expense' && !!draft.merchant.trim())
    if (type === 'transfer') {
      const from = pickFor('from', [isAsset(ref.payment(draft.paymentMethodId)) ? draft.paymentMethodId : undefined, lastFrom])
      patch({ type, paymentMethodId: from, toAccountId: pickFor('to', [draft.toAccountId, lastTo], from), fundingOpen: false, funding: [] })
    } else if (type === 'income') {
      patch({ type, categoryId: activeCategory('income', DEFAULT_CATEGORY_ID.income), paymentMethodId: pickFor('into', [lastInto, draft.paymentMethodId]), fundingOpen: false, funding: [] })
    } else {
      patch({ type, categoryId: activeCategory('expense', DEFAULT_CATEGORY_ID.expense), ...payFields(lastPay), fundingOpen: false, funding: [] })
    }
  }

  const replay = (el: HTMLElement | null, cls: string) => {
    if (!el) return
    el.classList.remove(cls)
    void el.offsetWidth
    el.classList.add(cls)
  }

  // Pop the number only for keypad input, not when a draft is loaded.
  const keyed = useRef(false)
  // Functional update: fast taps can land before React re-renders, so never read `draft` here.
  const press = (k: string) => {
    keyed.current = true
    setDraft((d) => {
      if (!d) return d
      const next = applyKey(d.amount, k)
      return next === undefined || next === d.amount ? d : { ...d, amount: next }
    })
  }
  useEffect(() => {
    if (keyed.current) replay(amtRef.current, 'bump')
    keyed.current = false
  }, [draft?.amount])

  const toCard = !!draft && draft.type === 'transfer' && isCard(ref.payment(draft.toAccountId))

  useEffect(() => {
    if (!open || !draft?.fundingOpen) return
    const frame = window.requestAnimationFrame(() => fundingRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
    return () => window.cancelAnimationFrame(frame)
  }, [open, draft?.fundingOpen])

  const editFunding = (index: number, field: 'month' | 'amount', value: string) => {
    if (!draft) return
    patch({ funding: draft.funding.map((row, i) => i === index ? { ...row, [field]: value, earnedAmount: undefined } : row) })
  }
  const clearFundingProvenance = (rows: Draft['funding']) => rows.map(({ month, amount }) => ({ month, amount }))

  const save = async () => {
    if (!draft || saving || merchantResolving) return
    if (!amount) {
      replay(amtWrapRef.current, 'shake')
      return
    }
    const fundingTotal = draft.funding.reduce((sum, row) => sum + Number(row.amount || 0), 0)
    if (draft.fundingOpen && (draft.funding.some((row) => !row.month || !/^[1-9]\d*$/.test(row.amount)) || fundingTotal !== amount || new Set(draft.funding.map((row) => row.month)).size !== draft.funding.length)) {
      toast(`資金月份合計需為 NT$ ${fmt(amount)}`, { kind: 'error' })
      return
    }
    setSaving(true)
    const input: TxInput = {
      type: draft.type,
      amount,
      merchant: draft.merchant,
      categoryId: draft.type === 'transfer' ? '' : draft.categoryId,
      paymentMethodId: draft.paymentMethodId,
      date: draft.date,
      time: draft.time,
      ...(draft.type === 'expense' && draft.mealTime.everEligible ? { allowFutureMealTime: true } : {}),
      note: draft.note,
      ...(draft.type === 'transfer' ? { toAccountId: draft.toAccountId, fee: draft.showFee ? fee : 0 } : {}),
      ...(draft.type === 'expense' && draft.sourceAccountId ? { sourceAccountId: draft.sourceAccountId } : {}),
      ...(draft.type === 'expense' && draft.cardId ? { cardId: draft.cardId } : {}),
      ...(draft.fundingOpen ? { funding: draft.funding.map((row) => ({ month: row.month, amount: Number(row.amount), ...(row.earnedAmount !== undefined ? { earnedAmount: row.earnedAmount } : {}) })) } : {}),
    }
    try {
      if (editId) {
        await updateTransaction(editId, input)
        toast('已更新')
      } else if (saveNew) {
        const message = await saveNew(input)
        toast(message || `已記下 NT$ ${fmt(amount)}，並對應必要支出`)
      } else {
        await addTransaction(input)
        toast(
          draft.type === 'transfer'
            ? toCard
              ? `已繳卡費 NT$ ${fmt(amount)}，不算支出`
              : `已互轉 NT$ ${fmt(amount)}，不算收支`
            : `已記下${draft.type === 'income' ? '收入' : ''} NT$ ${fmt(amount)}`,
        )
        void requestPersistentStorage()
      }
      onClose()
    } catch (e) {
      // Keep the sheet open with everything the user typed (spec 0.15).
      toast(e instanceof MoneyError ? e.message : '沒有存到，請再試一次', { kind: 'error' })
      setSaving(false)
    }
  }

  const remove = async () => {
    if (!editId || saving) return
    setSaving(true)
    try {
      const deleted = await deleteEntry(editId)
      onClose()
      toast(`已刪除 ${deleted.length > 1 ? '互轉和手續費' : '1 筆'}`, {
        undo: () => {
          restoreTransaction(deleted).then(
            () => toast('已復原'),
            () => toast('復原失敗，請再試一次', { kind: 'error' }),
          )
        },
      })
    } catch (e) {
      toast(e instanceof MoneyError ? e.message : '刪除失敗，請再試一次', { kind: 'error' })
      setSaving(false)
    }
  }

  // Hardware keyboard (desktop testing, iPad keyboards).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (asking || pick) return
      const tag = (document.activeElement?.tagName ?? '').toUpperCase()
      const inField = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return
        e.preventDefault() // handled here: page-level Esc must not also act on it
        if (inField) (document.activeElement as HTMLElement).blur()
        else requestClose()
        return
      }
      if (inField || e.metaKey || e.ctrlKey || e.altKey) return
      // Let Enter/Space activate a focused button (e.g. 取消) instead of saving.
      if (e.key === 'Enter' && tag === 'BUTTON') return
      if (/^[0-9]$/.test(e.key)) {
        press(e.key)
        e.preventDefault()
      } else if (e.key === 'Backspace') {
        press('back')
        e.preventDefault()
      } else if (e.key === 'Enter') {
        void save()
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const onFieldFocus = (isMerchant: boolean) => {
    setTyping(true)
    if (isMerchant) setMerchantFocused(true)
  }
  const onFieldBlur = (isMerchant: boolean) => {
    if (isMerchant) setMerchantFocused(false)
    window.setTimeout(() => {
      const a = document.activeElement
      if (!(a && sheetRef.current?.contains(a) && a.tagName === 'INPUT')) setTyping(false)
    }, 60)
  }

  /** "餘額 52,300" / "預扣 8,320" / "尚未設定餘額" under an account's name. */
  const balanceLine = (id: string) => {
    const p = ref.payment(id)
    if (isMethod(p)) return ''
    const b = balances?.get(id)
    if (b === undefined) return '尚未設定餘額'
    return `${isCard(p) ? '預扣' : '餘額'} ${fmt(b)}`
  }

  const onPick = (id: string) => {
    if (!draft || !pick) return
    if (pick === 'to') {
      const card = ref.payment(id)
      const pending = balances?.get(id) ?? 0
      // D-119: paying a card bill starts with the whole 預扣 (when nothing is typed yet).
      return patch({ toAccountId: id, ...(isCard(card) && !amount && pending > 0 ? { amount: String(pending) } : {}) })
    }
    if (pick === 'from') return patch({ paymentMethodId: id, funding: clearFundingProvenance(draft.funding), ...(id === draft.toAccountId ? { toAccountId: pickFor('to', [lastTo], id) } : {}) })
    patch({ paymentMethodId: id })
  }

  const today = toYmd(new Date())
  const title = editId ? '編輯紀錄' : '記一筆'
  const pickValue = !draft || !pick ? '' : pick === 'to' ? draft.toAccountId : draft.paymentMethodId
  const recent = { into: [lastInto], from: [lastFrom], to: [lastTo] }
  const payChoice = draft ? { paymentMethodId: draft.paymentMethodId, sourceAccountId: draft.sourceAccountId || undefined, cardId: draft.cardId || undefined } : null
  const pay = payChoice ? describePay(payChoice, (id) => ref.payments.find((p) => p.id === id)) : null
  const onPay = (o: PayOption) => {
    paymentLocked.current = true
    setMerchantResolving(false)
    patch({ paymentMethodId: o.paymentMethodId, sourceAccountId: o.sourceAccountId ?? '', cardId: o.cardId ?? '', funding: draft ? clearFundingProvenance(draft.funding) : [] })
  }

  const changeMerchant = (merchant: string, categoryId?: string) => {
    if (draft?.type === 'expense' && !editId && !paymentLocked.current) setMerchantResolving(true)
    patch({ merchant, ...(categoryId ? { categoryId } : {}) })
  }

  const dateTimePills = draft && (
    <>
      <label className={'pill' + (draft.date !== today ? ' on' : '')} htmlFor="f-date">
        <Icon name="cal" />
        <span>{dayLabel(fromYmd(draft.date), { short: true })}</span>
        <input
          id="f-date"
          type="date"
          className="pill-input"
          max={today}
          value={draft.date}
          aria-label="日期"
          onClick={(e) => {
            try {
              e.currentTarget.showPicker()
            } catch {
              /* not supported: native tap still opens the picker */
            }
          }}
          onChange={(e) => {
            const v = e.target.value
            if (!v) return
            const date = v > today ? today : v
            if (date === draft.date) return
            // Keep the selected time; outside this expense's meal session, today cannot be later than now.
            const nowHm = timeLabel(new Date())
            // A new date makes the time the user's own, as the save does (D-100).
            patch(date === today && draft.time > nowHm && !(draft.type === 'expense' && draft.mealTime.everEligible) ? { date, time: nowHm, timeSource: undefined } : { date, timeSource: date === openedAt.current.date && draft.time === openedAt.current.time ? openedAt.current.timeSource : undefined })
          }}
        />
      </label>
      <label className={'pill' + (draft.timeSource ? ' approx' : '')} htmlFor="f-time">
        <Icon name="clock" />
        <span className="num-ui">{draft.time}</span>
        {draft.timeSource && <small>{draft.timeSource === 'notification' ? '通知時間' : '時間未知'}</small>}
        <input
          id="f-time"
          type="time"
          className="pill-input"
          value={draft.time}
          aria-label="時間"
          onClick={(e) => {
            try {
              e.currentTarget.showPicker()
            } catch {
              /* not supported: native tap still opens the picker */
            }
          }}
          onChange={(e) => {
            const v = e.target.value
            if (!/^\d{2}:\d{2}$/.test(v)) return
            const nowHm = timeLabel(new Date())
            setDraft((d) => d ? {
              ...d,
              time: d.date === today && v > nowHm && !(d.type === 'expense' && d.mealTime.everEligible) &&
                !(editId && d.date === openedAt.current.date && v === openedAt.current.time) ? nowHm : v,
              timeSource: undefined,
              mealTime: { ...d.mealTime, manuallyChanged: true, originalTime: undefined },
            } : d)
          }}
        />
      </label>
    </>
  )

  const notePill = draft && (
    <button
      type="button"
      className={'pill' + (draft.note.trim() ? ' on' : '')}
      onClick={() => {
        patch({ showNote: true })
        window.setTimeout(() => noteRef.current?.focus(), 0)
      }}
    >
      <Icon name="note" />
      <span>備註</span>
    </button>
  )

  const fundingPill = draft && !feeRecord && (draft.type === 'expense' || (draft.type === 'transfer' && !toCard)) && (
    <button
      type="button"
      className={'pill' + (draft.fundingOpen ? ' on' : '')}
      aria-expanded={draft.fundingOpen}
      aria-controls="funding-editor"
      onClick={() => patch({ fundingOpen: !draft.fundingOpen, funding: draft.fundingOpen ? [] : [{ month: draft.date.slice(0, 7), amount: draft.amount }] })}
    >
      <Icon name="calendar" />
      <span>資金月份分配</span>
    </button>
  )

  return (
    <BottomSheet
      open={open}
      onClose={requestClose}
      escClose={false}
      labelledBy="entry-title"
      sheetRef={sheetRef}
      className={[typing && 'typing', draft?.fundingOpen && 'funding-open'].filter(Boolean).join(' ') || undefined}
      head={
        <div className="sheet-bar">
          <button type="button" className="txt-btn" onClick={requestClose}>
            取消
          </button>
          <h2 className="sr" id="entry-title">
            {title}
          </h2>
          {draft && !feeRecord ? <Seg label="類型" className="kind-seg" options={KIND_OPTIONS} value={draft.type} onChange={switchType} /> : <span />}
          {editId ? (
            <button type="button" className="del-btn" aria-label="刪除這筆" onClick={remove} disabled={saving}>
              <Icon name="trash" />
            </button>
          ) : (
            <span />
          )}
        </div>
      }
    >
      {draft && (
        <>
          {banner && (
            <p className="entry-banner">
              <Icon name="link" />
              {banner}
            </p>
          )}
          {reconDetail && <>
            {reconDetail.map((detail) => <p className="entry-banner" key={detail.key}>{detail.summary !== '尚未核對' && detail.summary !== '尚未匯入' && <Icon name="check" />}{detail.label} · {detail.summary}</p>)}
            {reconDetail.some((detail) => detail.evidence) && <>
              <button type="button" className="btn-quiet" onClick={() => setShowReconEvidence(!showReconEvidence)}>{showReconEvidence ? '收起核對依據' : '查看核對依據'}</button>
              {showReconEvidence && reconDetail.filter((detail) => detail.evidence).map((detail) => <p className="entry-banner" key={detail.key}>{detail.label}：{detail.evidence}</p>)}
            </>}
          </>}
          {feeRecord && (
            <p className="entry-banner">
              <Icon name="swap" />
              這是一筆互轉的手續費，日期跟著那筆互轉；刪除那筆互轉時會一起刪除。
            </p>
          )}
          <div className="amt-wrap" ref={amtWrapRef}>
            <span className="cur">NT$</span>
            <span
              ref={amtRef}
              className={'amt num' + (!amount ? ' zero' : '') + (amount && draft.type === 'income' ? ' income' : '')}
              aria-live="polite"
              aria-label={`金額 ${fmt(amount)} 元`}
            >
              {fmt(amount)}
            </span>
          </div>

          {draft.type === 'transfer' ? (
            <>
              {/* D-117 / D-119: a transfer is never income or expense; to a card it pays the bill. */}
              <p className="move-cap">
                {toCard ? (
                  <>
                    繳卡費<span className="move-tag">不算支出</span>
                  </>
                ) : (
                  '帳戶之間互轉，不算收入也不算支出'
                )}
              </p>
              <div className="move">
                <button type="button" className="mv" onClick={() => setPick('from')}>
                  <small>從</small>
                  <b>{ref.payment(draft.paymentMethodId).name}</b>
                  <span className="num-ui">{balanceLine(draft.paymentMethodId)}</span>
                </button>
                <button
                  type="button"
                  className="swap-btn"
                  aria-label="對調轉出和轉入"
                  disabled={toCard}
                  onClick={() => patch({ paymentMethodId: draft.toAccountId, toAccountId: draft.paymentMethodId, funding: clearFundingProvenance(draft.funding) })}
                >
                  <Icon name="swap" />
                </button>
                <button type="button" className="mv" onClick={() => setPick('to')}>
                  <small>到</small>
                  <b>{ref.payment(draft.toAccountId).name}</b>
                  <span className="num-ui">{balanceLine(draft.toAccountId)}</span>
                </button>
              </div>
              {toCard && (balances?.get(draft.toAccountId) ?? 0) > 0 && (
                <div className="paycard">
                  <span>
                    目前預扣 <b className="num">{fmt(balances!.get(draft.toAccountId)!)}</b>
                  </span>
                  {amount !== balances!.get(draft.toAccountId) && (
                    <button type="button" onClick={() => patch({ amount: String(balances!.get(draft.toAccountId)) })}>
                      帶入全額
                    </button>
                  )}
                </div>
              )}
              <div className="meta">
                {dateTimePills}
                <button
                  type="button"
                  className={'pill' + (draft.showFee ? ' on' : '')}
                  onClick={() => {
                    patch({ showFee: !draft.showFee })
                    if (!draft.showFee) window.setTimeout(() => feeRef.current?.focus(), 0)
                  }}
                >
                  <Icon name="coin" />
                  <span>手續費{draft.showFee && fee ? ` ${fmt(fee)}` : ''}</span>
                </button>
                {notePill}
                {fundingPill}
              </div>
              {draft.showFee && (
                <label className="fee-row" htmlFor="f-fee">
                  <span>手續費</span>
                  <small>另記一筆「其他」支出，從 {ref.payment(draft.paymentMethodId).name} 扣</small>
                  <input
                    ref={feeRef}
                    id="f-fee"
                    className="num"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    placeholder="0"
                    autoComplete="off"
                    enterKeyHint="done"
                    value={draft.fee}
                    onChange={(e) => patch({ fee: e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 8) })}
                    onFocus={() => onFieldFocus(false)}
                    onBlur={() => onFieldBlur(false)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.currentTarget.blur()
                      }
                    }}
                  />
                </label>
              )}
            </>
          ) : (
            <>
              <label htmlFor="f-merchant" className="sr">
                {draft.type === 'income' ? '來源' : '商家'}
              </label>
              <input
                ref={merchantRef}
                id="f-merchant"
                className="merchant"
                placeholder={draft.type === 'income' ? '來源（選填）' : '商家（選填）'}
                autoComplete="off"
                enterKeyHint="done"
                maxLength={MERCHANT_MAX}
                value={draft.merchant}
                onChange={(e) => changeMerchant(e.target.value)}
                onFocus={() => onFieldFocus(true)}
                onBlur={() => onFieldBlur(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.currentTarget.blur()
                  }
                }}
              />
              {suggestions.length > 0 && (
                <div className="suggest" aria-label="最近用過的商家">
                  {suggestions.map((s) => (
                    <button
                      type="button"
                      key={s.merchant}
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={() => {
                        const cat = ref.categories.find((c) => c.id === s.categoryId && c.isActive && c.type === draft.type)
                        changeMerchant(s.merchant, cat?.id)
                        setSuggestions([])
                        merchantRef.current?.blur()
                      }}
                    >
                      <Icon name={ref.category(s.categoryId).icon} />
                      {s.merchant}
                      <small>{ref.category(s.categoryId).name}</small>
                    </button>
                  ))}
                </div>
              )}

              {/* D-127: icon tiles with the name under them (the name wraps rather than being cut). */}
              <div className="chips" role="group" aria-label="分類">
                {chips.map((c) => (
                  <button type="button" key={c.id} className="chip" aria-pressed={c.id === draft.categoryId} onClick={() => patch({ categoryId: c.id })}>
                    <span className="ico">
                      <Icon name={c.icon} />
                    </span>
                    <span className="name">{c.name}</span>
                  </button>
                ))}
              </div>

              {/* D-65: salary can be recorded with its full payslip instead. */}
              {!editId && draft.type === 'income' && draft.categoryId === SALARY_CATEGORY_ID && (
                <button type="button" className="payslip-hint" onClick={onUsePayslip}>
                  <Icon name="receipt" />
                  用薪資單記錄明細 ›
                </button>
              )}

              <div className="meta">
                {/* D-121: a fee is dated with its transfer, so its date is changed there. */}
                {!feeRecord && dateTimePills}
                <button type="button" className="pill pill-pay" onClick={() => setPick(draft.type === 'income' ? 'into' : 'pay')}>
                  {draft.type === 'income' ? <small>存入</small> : <Icon name={payIcon(ref.payment(draft.paymentMethodId))} />}
                  <span>{draft.type === 'income' || !pay ? ref.payment(draft.paymentMethodId).name : pay.label}</span>
                </button>
                {notePill}
                {fundingPill}
              </div>
            </>
          )}

          {draft.fundingOpen && fundingPill && (
            <section ref={fundingRef} id="funding-editor" className="funding-editor" aria-label="資金月份分配">
                <div className="funding-rows">
                  {draft.funding.map((row, i) => (
                    <div className="funding-row" key={i}>
                      <label>來源月份<input type="month" max={draft.date.slice(0, 7)} value={row.month} onChange={(e) => editFunding(i, 'month', e.target.value)} onFocus={() => onFieldFocus(false)} onBlur={() => onFieldBlur(false)} /></label>
                      <label>金額<input type="text" inputMode="numeric" pattern="[0-9]*" value={row.amount} onChange={(e) => editFunding(i, 'amount', e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 9))} onFocus={() => onFieldFocus(false)} onBlur={() => onFieldBlur(false)} /></label>
                      {draft.funding.length > 1 && <button type="button" className="funding-remove" aria-label={`移除第 ${i + 1} 個月份`} onClick={() => patch({ funding: draft.funding.filter((_, j) => j !== i) })}>×</button>}
                    </div>
                  ))}
                  <div className="funding-actions">
                    <button type="button" onClick={() => patch({ funding: [...draft.funding, { month: '', amount: '' }] })}>＋ 加入月份</button>
                    <span>已分配 {fmt(draft.funding.reduce((sum, row) => sum + Number(row.amount || 0), 0))} / {fmt(amount)}</span>
                  </div>
                </div>
            </section>
          )}

          {draft.showNote && (
            <div className="note-row">
              <label htmlFor="f-note" className="sr">
                備註
              </label>
              <input
                ref={noteRef}
                id="f-note"
                className="field"
                placeholder="寫點備註"
                maxLength={NOTE_MAX}
                autoComplete="off"
                enterKeyHint="done"
                value={draft.note}
                onChange={(e) => patch({ note: e.target.value })}
                onFocus={() => onFieldFocus(false)}
                onBlur={() => onFieldBlur(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.currentTarget.blur()
                  }
                }}
              />
            </div>
          )}

          <div className="keypad">
            {KEYS.map((key) => (
              <button
                type="button"
                key={key.k}
                className={'key' + (key.cls ? ' ' + key.cls : '')}
                aria-label={key.k === 'back' ? '刪除一位' : undefined}
                onClick={() => press(key.k)}
              >
                {key.k === 'back' ? <Icon name="backspace" /> : (key.label ?? key.k)}
              </button>
            ))}
            <button type="button" className={'key save' + (!amount ? ' off' : '')} onClick={save} disabled={saving || merchantResolving}>
              <Icon name="check" />
              <span>{editId ? '更新' : '儲存'}</span>
            </button>
          </div>
          <button type="button" className="alt-save" onPointerDown={(e) => e.preventDefault()} onClick={save} disabled={saving || merchantResolving}>
            {editId ? '更新' : '儲存'}
          </button>
        </>
      )}
      <PayPicker
        open={pick === 'pay'}
        groups={groups}
        value={payChoice ? payKey(payChoice) : ''}
        recent={defaultPay(groups, lastPay, lastSource, walletCards?.[lastPay])}
        balances={balances}
        onPick={onPay}
        onClose={() => setPick(null)}
      />
      <AccountPicker
        open={pick !== null && pick !== 'pay'}
        role={pick === null || pick === 'pay' ? 'into' : pick}
        value={pickValue}
        recent={pick && pick !== 'pay' ? recent[pick] : []}
        exclude={pick === 'to' ? draft?.paymentMethodId : undefined}
        balances={balances}
        onPick={onPick}
        onClose={() => setPick(null)}
      />
    </BottomSheet>
  )
}
