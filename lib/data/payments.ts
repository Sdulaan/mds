import 'server-only';
import { query } from '@/lib/db';
import { requireUser } from '@/lib/auth';

// Cash payments to creditors and purchase returns against GRNs (read-only; see actions/paymentActions.ts).

export interface CashPayment {
  id: string;
  entity_id: string;
  entity_name: string;
  purchase_id: string | null;
  grn_number: string | null;
  purchase_return_id: string | null;
  payment_date: string;
  amount: number;
  reference: string | null;
  remarks: string | null;
  created_by_name: string | null;
  created_at: string;
}

export interface PurchaseReturn {
  id: string;
  purchase_id: string;
  entity_id: string;
  entity_name: string;
  grn_number: string | null;
  purchase_date: string;
  purchase_amount: number;
  return_date: string;
  amount: number;
  remarks: string | null;
  cancelled_transaction_id: string | null;
  cancelled_cheque_number: string | null;
  created_by_name: string | null;
  created_at: string;
}

/** A creditor's GRN with what is still payable on it (for the return / cash payment forms). */
export interface CreditorGrn {
  id: string;
  grn_number: string | null;
  purchase_date: string;
  amount: number;
  returned: number;
  paid: number;
  remaining: number;
  /** Creditor cheques on this GRN that are still pending (can be cancelled for a return). */
  cheques: { id: string; cheque_number: string; cheque_date: string; amount: number; on_grn: number }[];
}

export interface PaymentFilters {
  entityId?: string;
  purchaseId?: string;
  from?: string;
  to?: string;
}

function where(filters: PaymentFilters, dateColumn: string, entityColumn: string, purchaseColumn: string, params: unknown[]): string {
  const c: string[] = [];
  const add = (v: unknown) => (params.push(v), `$${params.length}`);
  if (filters.entityId) c.push(`${entityColumn} = ${add(filters.entityId)}::uuid`);
  if (filters.purchaseId) c.push(`${purchaseColumn} = ${add(filters.purchaseId)}::uuid`);
  if (filters.from) c.push(`${dateColumn} >= ${add(filters.from)}::date`);
  if (filters.to) c.push(`${dateColumn} <= ${add(filters.to)}::date`);
  return c.length ? `WHERE ${c.join(' AND ')}` : '';
}

export async function getCashPayments(filters: PaymentFilters = {}, limit = 500): Promise<CashPayment[]> {
  await requireUser();
  const params: unknown[] = [];
  const rows = await query(
    `SELECT cp.id, cp.entity_id, e.name AS entity_name, cp.purchase_id, p.grn_number, cp.purchase_return_id,
            cp.payment_date::text, cp.amount::float AS amount, cp.reference, cp.remarks,
            u.username AS created_by_name, cp.created_at::text
     FROM cash_payments cp
     JOIN entities e ON e.id = cp.entity_id
     LEFT JOIN purchases p ON p.id = cp.purchase_id
     LEFT JOIN users u ON u.id = cp.created_by
     ${where(filters, 'cp.payment_date', 'cp.entity_id', 'cp.purchase_id', params)}
     ORDER BY cp.payment_date DESC, cp.created_at DESC
     LIMIT ${limit}`,
    params
  );
  return rows as CashPayment[];
}

export async function getPurchaseReturns(filters: PaymentFilters = {}, limit = 500): Promise<PurchaseReturn[]> {
  await requireUser();
  const params: unknown[] = [];
  const rows = await query(
    `SELECT r.id, r.purchase_id, p.entity_id, e.name AS entity_name, p.grn_number, p.purchase_date::text,
            p.amount::float AS purchase_amount, r.return_date::text, r.amount::float AS amount, r.remarks,
            r.cancelled_transaction_id, t.cheque_number AS cancelled_cheque_number,
            u.username AS created_by_name, r.created_at::text
     FROM purchase_returns r
     JOIN purchases p ON p.id = r.purchase_id
     JOIN entities e ON e.id = p.entity_id
     LEFT JOIN transactions t ON t.id = r.cancelled_transaction_id
     LEFT JOIN users u ON u.id = r.created_by
     ${where(filters, 'r.return_date', 'p.entity_id', 'r.purchase_id', params)}
     ORDER BY r.return_date DESC, r.created_at DESC
     LIMIT ${limit}`,
    params
  );
  return rows as PurchaseReturn[];
}

/** SQL pieces for a GRN `p`: returns, live cheques and cash paid on it. */
export const GRN_RETURNED = `COALESCE((SELECT SUM(r.amount) FROM purchase_returns r WHERE r.purchase_id = p.id), 0)`;
export const GRN_CHEQUES = `COALESCE((SELECT SUM(g.amount) FROM cheque_grns g JOIN transactions t ON t.id = g.transaction_id
  WHERE g.purchase_id = p.id AND t.status <> 'CANCELLED'), 0)`;
export const GRN_CASH = `COALESCE((SELECT SUM(cp.amount) FROM cash_payments cp WHERE cp.purchase_id = p.id), 0)`;

/** Every GRN of a creditor, newest first, with returns, payments, remaining payable and pending cheques. */
export async function getCreditorGrns(entityId: string): Promise<CreditorGrn[]> {
  await requireUser();
  const [grns, cheques] = await Promise.all([
    query(
      `SELECT p.id, p.grn_number, p.purchase_date::text, p.amount::float AS amount,
              ${GRN_RETURNED}::float AS returned, (${GRN_CHEQUES} + ${GRN_CASH})::float AS paid
       FROM purchases p WHERE p.entity_id = $1
       ORDER BY p.purchase_date DESC, p.created_at DESC`,
      [entityId]
    ),
    query(
      `SELECT g.purchase_id, t.id, t.cheque_number, t.cheque_date::text, t.amount::float AS amount, g.amount::float AS on_grn
       FROM cheque_grns g JOIN transactions t ON t.id = g.transaction_id
       JOIN purchases p ON p.id = g.purchase_id
       WHERE p.entity_id = $1 AND t.status = 'PENDING'
       ORDER BY t.cheque_date, t.cheque_number`,
      [entityId]
    ),
  ]);
  return grns.map((g) => ({
    ...g,
    remaining: Math.round((g.amount - g.returned - g.paid) * 100) / 100,
    cheques: cheques
      .filter((c) => c.purchase_id === g.id)
      .map((c) => ({ id: c.id, cheque_number: c.cheque_number, cheque_date: c.cheque_date, amount: c.amount, on_grn: c.on_grn })),
  })) as CreditorGrn[];
}
