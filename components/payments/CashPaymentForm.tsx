'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, Check, Loader2 } from 'lucide-react';
import { saveCashPayment } from '@/actions/paymentActions';
import Combobox from '@/components/Combobox';
import DateInput from '@/components/DateInput';
import { useFormAction } from '@/components/useFormAction';
import { formatDate } from '@/lib/dates';
import { formatNumber } from '@/lib/format';
import { alertError, alertSuccess, btnPrimary, cn, input, label } from '@/lib/ui';
import { useCreditorGrns } from './useCreditorGrns';

interface CashPaymentFormProps {
  creditors: { id: string; name: string }[];
  today: string;
  initialCreditor?: string;
  initialGrn?: string;
}

/** Cash paid to a creditor (e.g. On Approval creditors), optionally against one of their GRNs. */
export default function CashPaymentForm({ creditors, today, initialCreditor = '', initialGrn = '' }: CashPaymentFormProps) {
  const router = useRouter();
  const [name, setName] = useState(initialCreditor);
  const [grnId, setGrnId] = useState(initialGrn);
  const match = creditors.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
  const { grns, loading, reload } = useCreditorGrns(match?.id);
  const { state, pending, formRef, onSubmit } = useFormAction(async (prev, fd) => {
    const r = await saveCashPayment(prev, fd);
    if (r.success) {
      setGrnId('');
      reload();
      router.refresh();
    }
    return r;
  });
  const options = useMemo(() => creditors.map((c) => ({ value: c.name })), [creditors]);
  // GRNs with something still payable, plus the one asked for in the link.
  const payable = grns.filter((g) => g.remaining > 0.005 || g.id === grnId);
  const grn = grns.find((g) => g.id === grnId);

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-4">
      <input type="hidden" name="entity_id" value={match?.id ?? ''} />
      {state.message && (
        <div role="alert" className={cn(state.success ? alertSuccess : alertError, 'flex items-center gap-2.5')}>
          {state.success ? <Check className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />}
          {state.message}
        </div>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor="cp-creditor" className={label}>Creditor *</label>
          <Combobox
            id="cp-creditor" value={name} required placeholder="Search creditors…" emptyText="No creditor matches this name"
            onChange={(v) => { setName(v); setGrnId(''); }} options={options}
          />
          {name && !match && <p className="mt-1 text-xs text-pending">No creditor with this name.</p>}
        </div>
        <div>
          <label htmlFor="cp-grn" className={label}>GRN (optional)</label>
          <select id="cp-grn" name="purchase_id" value={grnId} onChange={(e) => setGrnId(e.target.value)} disabled={!match || loading} className={input}>
            <option value="">{loading ? 'Loading GRNs…' : 'Not against a GRN'}</option>
            {payable.map((g) => (
              <option key={g.id} value={g.id}>
                GRN {g.grn_number ?? '—'} · {formatDate(g.purchase_date)} · payable {formatNumber(g.remaining)}
              </option>
            ))}
          </select>
          {grn && <p className="mt-1 text-xs text-muted">Still payable on this GRN: {formatNumber(grn.remaining)}</p>}
        </div>
        <div>
          <label htmlFor="cp-date" className={label}>Payment Date *</label>
          <DateInput id="cp-date" name="payment_date" required defaultValue={today} />
        </div>
        <div>
          <label htmlFor="cp-amount" className={label}>Amount (LKR) *</label>
          <input id="cp-amount" name="amount" type="number" min="0.01" step="0.01" required placeholder="0.00"
            max={grn ? Math.max(grn.remaining, 0) : undefined} className={cn(input, 'tabular-nums')} />
        </div>
        <div>
          <label htmlFor="cp-ref" className={label}>Reference</label>
          <input id="cp-ref" name="reference" maxLength={100} placeholder="Receipt / voucher no." className={input} />
        </div>
        <div>
          <label htmlFor="cp-remarks" className={label}>Remarks</label>
          <input id="cp-remarks" name="remarks" className={input} />
        </div>
      </div>
      <button type="submit" disabled={pending || !match} className={cn(btnPrimary, 'min-w-44')}>
        {pending ? <><Loader2 className="h-4 w-4 animate-spin" /> Saving…</> : 'Record Cash Payment'}
      </button>
    </form>
  );
}
