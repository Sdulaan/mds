import Link from 'next/link';
import type { Metadata } from 'next';
import { Trash2 } from 'lucide-react';
import { deletePurchaseReturn } from '@/actions/paymentActions';
import { canDelete, requireUser } from '@/lib/auth';
import { getEntityOptions } from '@/lib/data/entities';
import { getPurchaseReturns } from '@/lib/data/payments';
import { getPurchase } from '@/lib/data/purchases';
import { formatDate, todayKey } from '@/lib/dates';
import { isDateKey, isUuid, pick } from '@/lib/filters';
import { formatAmount, formatNumber } from '@/lib/format';
import { btnSecondary, card, cn, input, td, th } from '@/lib/ui';
import ConfirmButton from '@/components/ConfirmButton';
import DateInput from '@/components/DateInput';
import PageHeader from '@/components/PageHeader';
import PurchaseReturnForm from '@/components/payments/PurchaseReturnForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Purchase Returns' };

export default async function PurchaseReturnsPage({ searchParams }: PageProps<'/purchase-returns'>) {
  const user = await requireUser();
  const sp = await searchParams;
  const entity = pick(sp, 'entity');
  const grn = pick(sp, 'grn');
  const from = isDateKey(pick(sp, 'from')) ? pick(sp, 'from') : undefined;
  const to = isDateKey(pick(sp, 'to')) ? pick(sp, 'to') : undefined;
  const filters = { entityId: isUuid(entity) ? entity : undefined, from, to };
  const [creditors, rows, purchase] = await Promise.all([
    getEntityOptions('VENDOR'),
    getPurchaseReturns(filters),
    isUuid(grn) ? getPurchase(grn) : Promise.resolve(null),
  ]);
  const total = rows.reduce((s, r) => s + r.amount, 0);
  const admin = canDelete(user);

  return (
    <div>
      <PageHeader
        title="Purchase Returns"
        description="Goods returned against an original GRN, full or partial. The original purchase is kept unchanged; the return is recorded on its own date, with an optional cheque cancellation and cash payment."
      />

      <section className={`${card} mb-6 p-5`}>
        <h2 className="mb-4 text-base font-semibold text-fg">GRN against purchase return</h2>
        <PurchaseReturnForm creditors={creditors} today={todayKey()} initialCreditor={purchase?.entity_name} initialGrn={purchase?.id} />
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
        {(filters.entityId || from || to) && <Link href="/purchase-returns" className={btnSecondary}>Clear</Link>}
      </form>

      <p className="mb-3 text-sm text-muted">
        {rows.length.toLocaleString()} return{rows.length === 1 ? '' : 's'} · <span className="font-semibold text-fg">{formatAmount(total)}</span>
      </p>

      {rows.length === 0 ? (
        <p className={`${card} py-12 text-center text-sm text-subtle`}>No purchase returns recorded.</p>
      ) : (
        <div className={`${card} overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-2 text-left">
                  <th className={th}>Return Date</th>
                  <th className={th}>Creditor</th>
                  <th className={th}>GRN No.</th>
                  <th className={th}>GRN Date</th>
                  <th className={cn(th, 'text-right')}>Purchase (LKR)</th>
                  <th className={cn(th, 'text-right')}>Returned (LKR)</th>
                  <th className={th}>Cancelled Cheque</th>
                  <th className={th}>Remarks</th>
                  {admin && <th className={th}><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id} className="transition-colors hover:bg-surface-2/60">
                    <td className={`${td} whitespace-nowrap text-muted`}>{formatDate(r.return_date)}</td>
                    <td className={`${td} font-medium text-fg`}>{r.entity_name}</td>
                    <td className={`${td} font-mono text-xs`}><Link href={`/purchases/${r.purchase_id}`} className="text-fg hover:text-brand">{r.grn_number || '—'}</Link></td>
                    <td className={`${td} whitespace-nowrap text-muted`}>{formatDate(r.purchase_date)}</td>
                    <td className={`${td} whitespace-nowrap text-right tabular-nums text-muted`}>{formatNumber(r.purchase_amount)}</td>
                    <td className={`${td} whitespace-nowrap text-right font-medium tabular-nums text-fg`}>{formatNumber(r.amount)}</td>
                    <td className={`${td} font-mono text-xs`}>
                      {r.cancelled_transaction_id ? <Link href={`/cheques/${r.cancelled_transaction_id}`} className="text-fg hover:text-brand">{r.cancelled_cheque_number}</Link> : <span className="text-subtle">—</span>}
                    </td>
                    <td className={`${td} max-w-64 truncate text-muted`}>{r.remarks || ''}</td>
                    {admin && (
                      <td className={`${td} text-right`}>
                        <ConfirmButton action={deletePurchaseReturn.bind(null, r.id)} confirm="Delete this purchase return? A cheque it cancelled stays cancelled, and any cash payment made with it stays." className="text-subtle hover:text-bounced">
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
