'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, Check, Loader2, Plus } from 'lucide-react';
import { savePurchaseReturn } from '@/actions/paymentActions';
import Combobox from '@/components/Combobox';
import DateInput from '@/components/DateInput';
import { useFormAction } from '@/components/useFormAction';
import { formatDate } from '@/lib/dates';
import { formatNumber } from '@/lib/format';
import { alertError, alertSuccess, btnPrimary, btnSecondary, cn, input, label } from '@/lib/ui';
import { useCreditorGrns } from './useCreditorGrns';

interface PurchaseReturnFormProps {
  creditors: { id: string; name: string }[];
  today: string;
  initialCreditor?: string;
  initialGrn?: string;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Goods returned against an original GRN (full or partial). Optionally cancels a pending cheque on
 * that GRN and pays part of the revised balance in cash; a replacement cheque is then issued as usual.
 */
export default function PurchaseReturnForm({ creditors, today, initialCreditor = '', initialGrn = '' }: PurchaseReturnFormProps) {
  const router = useRouter();
  const [name, setName] = useState(initialCreditor);
  const [grnId, setGrnId] = useState(initialGrn);
  const [amount, setAmount] = useState('');
  const [chequeId, setChequeId] = useState('');
  const [replacement, setReplacement] = useState<{ creditor: string; remaining: number } | null>(null);
  const match = creditors.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
  const { grns, loading, reload } = useCreditorGrns(match?.id);
  const { state, pending, formRef, onSubmit } = useFormAction(async (prev, fd) => {
    const r = await savePurchaseReturn(prev, fd);
    if (r.success) {
      const data = r.data as { remaining: number; creditor: string };
      setReplacement(data.remaining > 0.005 ? { creditor: data.creditor, remaining: data.remaining } : null);
      setGrnId('');
      setAmount('');
      setChequeId('');
      reload();
      router.refresh();
    } else {
      setReplacement(null);
    }
    return r;
  });
  const options = useMemo(() => creditors.map((c) => ({ value: c.name })), [creditors]);
  const returnable = grns.filter((g) => g.amount - g.returned > 0.005);
  const grn = grns.find((g) => g.id === grnId);
  const cheque = grn?.cheques.find((c) => c.id === chequeId);
  const revised = grn ? round(grn.remaining - (Number(amount) || 0) + (cheque?.on_grn ?? 0)) : 0;

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-4">
      <input type="hidden" name="entity_id" value={match?.id ?? ''} />
      {state.message && (
        <div role="alert" className={cn(state.success ? alertSuccess : alertError, 'flex flex-wrap items-center gap-2.5')}>
          {state.success ? <Check className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />}
          <span className="flex-1">{state.message}</span>
          {state.success && replacement && (
            <Link href={`/cheques/new?type=DEBIT&creditor=${encodeURIComponent(replacement.creditor)}`} className={cn(btnSecondary, 'py-1.5')}>
              <Plus className="h-4 w-4" /> Issue replacement cheque
            </Link>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor="pr-creditor" className={label}>Creditor Name *</label>
          <Combobox
            id="pr-creditor" value={name} required placeholder="Search creditors…" emptyText="No creditor matches this name"
            onChange={(v) => { setName(v); setGrnId(''); setChequeId(''); }} options={options}
          />
          {name && !match && <p className="mt-1 text-xs text-pending">No creditor with this name.</p>}
        </div>
        <div className="sm:col-span-2 lg:col-span-1">
          <label htmlFor="pr-grn" className={label}>Original GRN Number *</label>
          <select id="pr-grn" name="purchase_id" required value={grnId} onChange={(e) => { setGrnId(e.target.value); setChequeId(''); }} disabled={!match || loading} className={input}>
            <option value="">{loading ? 'Loading GRNs…' : match ? 'Select GRN…' : 'Select a creditor first'}</option>
            {returnable.map((g) => (
              <option key={g.id} value={g.id}>
                GRN {g.grn_number ?? '—'} · {formatDate(g.purchase_date)} · {formatNumber(g.amount)}
              </option>
            ))}
          </select>
          {match && !loading && returnable.length === 0 && <p className="mt-1 text-xs text-subtle">No GRNs of this creditor can be returned.</p>}
        </div>
        <div>
          <label htmlFor="pr-date" className={label}>Return Date *</label>
          <DateInput id="pr-date" name="return_date" required defaultValue={today} />
        </div>
      </div>

      {grn && (
        <dl className="grid grid-cols-2 gap-3 rounded-lg bg-surface-2 p-3 text-sm sm:grid-cols-4">
          <div><dt className="text-xs text-subtle">Original purchase</dt><dd className="font-medium tabular-nums text-fg">{formatNumber(grn.amount)}</dd></div>
          <div><dt className="text-xs text-subtle">Already returned</dt><dd className="tabular-nums text-fg">{formatNumber(grn.returned)}</dd></div>
          <div><dt className="text-xs text-subtle">Paid (cheques + cash)</dt><dd className="tabular-nums text-fg">{formatNumber(grn.paid)}</dd></div>
          <div><dt className="text-xs text-subtle">Still payable</dt><dd className="font-medium tabular-nums text-fg">{formatNumber(grn.remaining)}</dd></div>
        </dl>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor="pr-amount" className={label}>Purchase Return Amount (LKR) *</label>
          <input id="pr-amount" name="amount" type="number" min="0.01" step="0.01" required placeholder="0.00" value={amount}
            onChange={(e) => setAmount(e.target.value)} max={grn ? round(grn.amount - grn.returned) : undefined} className={cn(input, 'tabular-nums')} />
          {grn && (
            <button type="button" onClick={() => setAmount(String(round(grn.amount - grn.returned)))} className="mt-1 text-xs font-medium text-brand hover:underline">
              Full return ({formatNumber(round(grn.amount - grn.returned))})
            </button>
          )}
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="pr-remarks" className={label}>Remarks</label>
          <input id="pr-remarks" name="remarks" placeholder="e.g. sales returns, non-moving stock" className={input} />
        </div>
        <div>
          <label htmlFor="pr-cheque" className={label}>Cancel issued cheque</label>
          <select id="pr-cheque" name="cancel_cheque_id" value={chequeId} onChange={(e) => setChequeId(e.target.value)} disabled={!grn || grn.cheques.length === 0} className={input}>
            <option value="">{grn && grn.cheques.length === 0 ? 'No pending cheques on this GRN' : 'Do not cancel a cheque'}</option>
            {grn?.cheques.map((c) => (
              <option key={c.id} value={c.id}>
                Cheque {c.cheque_number} · {formatDate(c.cheque_date)} · {formatNumber(c.amount)}
              </option>
            ))}
          </select>
          {cheque && cheque.amount > cheque.on_grn + 0.005 && (
            <p className="mt-1 text-xs text-pending">This cheque also pays other GRNs ({formatNumber(cheque.amount)} in all); all of it is cancelled.</p>
          )}
        </div>
        <div>
          <label htmlFor="pr-cash" className={label}>Pay remaining in cash (LKR)</label>
          <input id="pr-cash" name="cash_amount" type="number" min="0" step="0.01" placeholder="0.00" max={Math.max(revised, 0)} className={cn(input, 'tabular-nums')} />
          <p className="mt-1 text-xs text-subtle">Optional. Recorded as a cash payment on the return date.</p>
        </div>
        {grn && (
          <div className="self-center text-sm">
            <span className="text-muted">Revised payable after return{cheque ? ' and cancellation' : ''}: </span>
            <span className={cn('font-semibold tabular-nums', revised < -0.005 ? 'text-bounced' : 'text-fg')}>{formatNumber(revised)}</span>
            {revised < -0.005 && <p className="text-xs text-bounced">Issued cheques exceed the revised amount — cancel the cheque.</p>}
          </div>
        )}
      </div>
      <button type="submit" disabled={pending || !match || !grnId} className={cn(btnPrimary, 'min-w-44')}>
        {pending ? <><Loader2 className="h-4 w-4 animate-spin" /> Saving…</> : 'Record Purchase Return'}
      </button>
    </form>
  );
}
