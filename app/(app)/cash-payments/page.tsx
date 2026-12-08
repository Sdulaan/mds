import Link from 'next/link';
import type { Metadata } from 'next';
import { Trash2 } from 'lucide-react';
import { deleteCashPayment } from '@/actions/paymentActions';
import { canDelete, requireUser } from '@/lib/auth';
import { getEntityOptions } from '@/lib/data/entities';
import { getCashPayments } from '@/lib/data/payments';
import { getPurchase } from '@/lib/data/purchases';
import { formatDate, todayKey } from '@/lib/dates';
import { isDateKey, isUuid, pick } from '@/lib/filters';
import { formatAmount, formatNumber } from '@/lib/format';
import { btnSecondary, card, cn, input, td, th } from '@/lib/ui';
import ConfirmButton from '@/components/ConfirmButton';
import DateInput from '@/components/DateInput';
import PageHeader from '@/components/PageHeader';
import CashPaymentForm from '@/components/payments/CashPaymentForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Cash Payments' };

export default async function CashPaymentsPage({ searchParams }: PageProps<'/cash-payments'>) {
  const user = await requireUser();
  const sp = await searchParams;
  const entity = pick(sp, 'entity');
  const grn = pick(sp, 'grn');
  const from = isDateKey(pick(sp, 'from')) ? pick(sp, 'from') : undefined;
  const to = isDateKey(pick(sp, 'to')) ? pick(sp, 'to') : undefined;
  const filters = { entityId: isUuid(entity) ? entity : undefined, from, to };
  const [creditors, rows, purchase] = await Promise.all([
    getEntityOptions('VENDOR'),
    getCashPayments(filters),
    isUuid(grn) ? getPurchase(grn) : Promise.resolve(null),
  ]);
  const total = rows.reduce((s, r) => s + r.amount, 0);
  const admin = canDelete(user);

  return (
    <div>
      <PageHeader
        title="Cash Payments"
        description="Cash paid to creditors, including On Approval creditors. Cash payments count as payments in the creditor payables and payment summary reports."
      />

      <section className={`${card} mb-6 p-5`}>
        <h2 className="mb-4 text-base font-semibold text-fg">Record cash payment</h2>
        <CashPaymentForm creditors={creditors} today={todayKey()} initialCreditor={purchase?.entity_name} initialGrn={purchase?.id} />
      </section>

      <form className={`${card} mb-4 flex flex-wrap items-end gap-3 p-4`}>
        <select name="entity" defaultValue={filters.entityId ?? ''} className={cn(input, 'w-auto max-w-56')} aria-label="Creditor">
          <option value="">All creditors</option>
          {creditors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <div>
          <label htmlFor="f-from" className="mb-1 block text-xs font-medium text-muted">From date</label>
          <DateInput id="f-from" name="from" defaultValue={from} className="w-40" />
        </div>
        <div>
          <label htmlFor="f-to" className="mb-1 block text-xs font-medium text-muted">To date</label>
          <DateInput id="f-to" name="to" defaultValue={to} className="w-40" />
        </div>
        <button type="submit" className={btnSecondary}>Filter</button>
        {(filters.entityId || from || to) && <Link href="/cash-payments" className={btnSecondary}>Clear</Link>}
      </form>

      <p className="mb-3 text-sm text-muted">
        {rows.length.toLocaleString()} cash payment{rows.length === 1 ? '' : 's'} · <span className="font-semibold text-fg">{formatAmount(total)}</span>
      </p>

      {rows.length === 0 ? (
        <p className={`${card} py-12 text-center text-sm text-subtle`}>No cash payments recorded.</p>
      ) : (
        <div className={`${card} overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-2 text-left">
                  <th className={th}>Date</th>
                  <th className={th}>Creditor</th>
                  <th className={th}>GRN No.</th>
                  <th className={th}>Reference</th>
                  <th className={cn(th, 'text-right')}>Amount (LKR)</th>
                  <th className={th}>Remarks</th>
                  <th className={th}>Entered by</th>
                  {admin && <th className={th}><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id} className="transition-colors hover:bg-surface-2/60">
                    <td className={`${td} whitespace-nowrap text-muted`}>{formatDate(r.payment_date)}</td>
                    <td className={`${td} font-medium text-fg`}>{r.entity_name}</td>
                    <td className={`${td} font-mono text-xs`}>
                      {r.purchase_id ? <Link href={`/purchases/${r.purchase_id}`} className="text-fg hover:text-brand">{r.grn_number || '—'}</Link> : <span className="text-subtle">—</span>}
                    </td>
                    <td className={`${td} text-muted`}>{r.reference || ''}</td>
                    <td className={`${td} whitespace-nowrap text-right font-medium tabular-nums text-fg`}>{formatNumber(r.amount)}</td>
                    <td className={`${td} max-w-64 truncate text-muted`}>{r.remarks || ''}</td>
                    <td className={`${td} text-muted`}>{r.created_by_name ?? ''}</td>
                    {admin && (
                      <td className={`${td} text-right`}>
                        <ConfirmButton action={deleteCashPayment.bind(null, r.id)} confirm="Delete this cash payment? This cannot be undone." className="text-subtle hover:text-bounced" >
                          <Trash2 className="h-4 w-4" aria-label="Delete" />
                        </ConfirmButton>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
