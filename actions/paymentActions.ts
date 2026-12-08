'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { sql, transaction } from '@/lib/db';
import { canDelete, getCurrentUser } from '@/lib/auth';
import { logAudit } from '@/lib/audit';
import { getCreditorGrns, type CreditorGrn } from '@/lib/data/payments';
import { isUuid } from '@/lib/filters';
import { formatAmount } from '@/lib/format';
import { FORBIDDEN, FormError, UNAUTHORIZED, money, optionalDate, optionalText, text } from '@/lib/forms';
import type { ActionResult } from '@/types';

// Cash payments to creditors and purchase returns against GRNs. Neither ever changes or deletes the
// original purchase: each is its own record on its own date, so earlier months' figures stay as they were.

const round = (n: number) => Math.round(n * 100) / 100;

function revalidate() {
  revalidatePath('/cash-payments');
  revalidatePath('/purchase-returns');
  revalidatePath('/purchases', 'layout');
  revalidatePath('/payables');
  revalidatePath('/reports', 'layout');
  revalidatePath('/');
}

/** A creditor's GRNs with balances and pending cheques, for the return / cash payment forms. */
export async function loadCreditorGrns(entityId: string): Promise<CreditorGrn[]> {
  const user = await getCurrentUser();
  if (!user || !isUuid(entityId)) return [];
  return getCreditorGrns(entityId);
}

async function creditorName(entityId: string): Promise<string> {
  if (!isUuid(entityId)) throw new FormError('Please select a creditor.');
  const [entity] = await sql`SELECT name, type FROM entities WHERE id = ${entityId}`;
  if (!entity || entity.type !== 'VENDOR') throw new FormError('Please select a creditor.');
  return entity.name;
}

/** The GRN (of this creditor) with its current returns and payments. */
async function grnOf(purchaseId: string, entityId: string): Promise<CreditorGrn> {
  const grn = (await getCreditorGrns(entityId)).find((g) => g.id === purchaseId);
  if (!grn) throw new FormError('Please select a GRN of this creditor.');
  return grn;
}

// ─── Cash payments ────────────────────────────────────────────────────────────

export async function saveCashPayment(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return UNAUTHORIZED;
  try {
    const entityId = text(formData, 'entity_id', 36);
    const name = await creditorName(entityId);
    const paymentDate = optionalDate(formData, 'payment_date', 'Payment date');
    if (!paymentDate) throw new FormError('Payment date is required.');
    const amount = money(formData, 'amount', 'Amount');
    const purchaseId = text(formData, 'purchase_id', 36) || null;
    let grnLabel = '';
    if (purchaseId) {
      const grn = await grnOf(purchaseId, entityId);
      if (amount > grn.remaining + 0.005) {
        throw new FormError(`GRN ${grn.grn_number ?? ''} has only ${formatAmount(Math.max(grn.remaining, 0))} still payable.`);
      }
      grnLabel = ` for GRN ${grn.grn_number ?? ''}`;
    }
    const [row] = await sql`
      INSERT INTO cash_payments (entity_id, purchase_id, payment_date, amount, reference, remarks, created_by)
      VALUES (${entityId}, ${purchaseId}, ${paymentDate}, ${amount}, ${optionalText(formData, 'reference', 100)}, ${optionalText(formData, 'remarks', 2000)}, ${user.id})
      RETURNING id`;
    await logAudit({ table: 'cash_payments', recordId: row.id, action: 'CREATE', user, summary: `Cash payment ${formatAmount(amount)} to ${name}${grnLabel}` });
    revalidate();
    return { success: true, message: `Cash payment of ${formatAmount(amount)} to ${name} recorded.` };
  } catch (error) {
    if (error instanceof FormError) return { success: false, message: error.message };
    console.error('[saveCashPayment]', error);
    return { success: false, message: 'Failed to save the cash payment.' };
  }
}

export async function deleteCashPayment(id: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return UNAUTHORIZED;
  if (!canDelete(user)) return FORBIDDEN;
  if (!isUuid(id)) return { success: false, message: 'Cash payment not found.' };
  const [row] = await sql`
    DELETE FROM cash_payments cp USING entities e WHERE cp.id = ${id} AND e.id = cp.entity_id
    RETURNING cp.amount, cp.payment_date::text AS payment_date, e.name`;
  if (!row) return { success: false, message: 'Cash payment not found.' };
  await logAudit({ table: 'cash_payments', recordId: id, action: 'DELETE', user, summary: `Deleted cash payment ${formatAmount(row.amount)} to ${row.name} (${row.payment_date})` });
  revalidate();
  return { success: true, message: 'Cash payment deleted.' };
}

// ─── Purchase returns ─────────────────────────────────────────────────────────

/**
 * Records goods returned against an original GRN and, in the same step if asked: cancels a pending
 * cheque on that GRN (on the return date) and pays part of the revised balance in cash. A
 * replacement cheque is then issued as a normal creditor cheque against the same GRN.
 */
export async function savePurchaseReturn(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return UNAUTHORIZED;
  try {
    const entityId = text(formData, 'entity_id', 36);
    const name = await creditorName(entityId);
    const purchaseId = text(formData, 'purchase_id', 36);
    if (!isUuid(purchaseId)) throw new FormError('Please select the original GRN.');
    const grn = await grnOf(purchaseId, entityId);
    const returnDate = optionalDate(formData, 'return_date', 'Return date');
    if (!returnDate) throw new FormError('Return date is required.');
    if (returnDate < grn.purchase_date) throw new FormError('The return date cannot be before the GRN date.');
    const amount = money(formData, 'amount', 'Return amount');
    const returnable = round(grn.amount - grn.returned);
    if (amount > returnable + 0.005) {
      throw new FormError(`Only ${formatAmount(returnable)} of GRN ${grn.grn_number ?? ''} can still be returned (GRN ${formatAmount(grn.amount)}, already returned ${formatAmount(grn.returned)}).`);
    }
    const remarks = optionalText(formData, 'remarks', 2000);

    const chequeId = text(formData, 'cancel_cheque_id', 36) || null;
    const cheque = chequeId ? grn.cheques.find((c) => c.id === chequeId) : undefined;
    if (chequeId && !cheque) throw new FormError('The cheque to cancel must be a pending cheque on this GRN.');

    // Still payable on the GRN after this return and the cancellation.
    const remaining = round(grn.remaining - amount + (cheque?.on_grn ?? 0));
    const cashRaw = text(formData, 'cash_amount', 30);
    const cash = cashRaw ? money(formData, 'cash_amount', 'Cash payment') : 0;
    if (cash > Math.max(remaining, 0) + 0.005) {
      throw new FormError(`The cash payment cannot be more than the ${formatAmount(Math.max(remaining, 0))} still payable on this GRN.`);
    }

    const returnId = randomUUID();
    const statements: { text: string; params: unknown[] }[] = [
      {
        text: `INSERT INTO purchase_returns (id, purchase_id, return_date, amount, remarks, cancelled_transaction_id, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        params: [returnId, purchaseId, returnDate, amount, remarks, cheque?.id ?? null, user.id],
      },
    ];
    if (cheque) {
      // Cancelled on the actual date (the return date); the cheque's status follows from its dates.
      statements.push({
        text: `UPDATE transactions SET cancelled_date = $1, updated_at = NOW(), updated_by = $2
               WHERE id = $3 AND transaction_type = 'DEBIT' AND status = 'PENDING'`,
        params: [returnDate, user.id, cheque.id],
      });
    }
    if (cash > 0) {
      statements.push({
        text: `INSERT INTO cash_payments (entity_id, purchase_id, purchase_return_id, payment_date, amount, reference, remarks, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        params: [entityId, purchaseId, returnId, returnDate, cash, 'Purchase return', remarks, user.id],
      });
    }
    await transaction(statements);

    const grnLabel = `GRN ${grn.grn_number ?? ''}`;
    await logAudit({ table: 'purchase_returns', recordId: returnId, action: 'CREATE', user, summary: `Purchase return ${formatAmount(amount)} against ${grnLabel} (${name})` });
    await logAudit({ table: 'purchases', recordId: purchaseId, action: 'RETURN', user, summary: `Purchase return ${formatAmount(amount)} recorded against ${grnLabel} (${name}) on ${returnDate}` });
    if (cheque) {
      await logAudit({
        table: 'transactions', recordId: cheque.id, action: 'STATUS', user,
        summary: `Cheque ${cheque.cheque_number} (${name}): Pending → Cancelled (purchase return on ${grnLabel})`,
        changes: { cancelled_date: { from: null, to: returnDate } },
      });
    }
    if (cash > 0) {
      await logAudit({ table: 'cash_payments', recordId: null, action: 'CREATE', user, summary: `Cash payment ${formatAmount(cash)} to ${name} for ${grnLabel} (purchase return)` });
    }
    revalidate();

    const left = round(remaining - cash);
    const parts = [`Return of ${formatAmount(amount)} recorded against ${grnLabel}.`];
    if (cheque) parts.push(`Cheque ${cheque.cheque_number} cancelled.`);
    if (cash > 0) parts.push(`Cash payment of ${formatAmount(cash)} recorded.`);
    if (left > 0.005) parts.push(`${formatAmount(left)} is still payable — issue a replacement cheque or record a cash payment.`);
    else if (left < -0.005) parts.push(`Cheques now pay ${formatAmount(-left)} more than is payable on this GRN — cancel the old cheque and issue a replacement.`);
    return { success: true, message: parts.join(' '), data: { remaining: left, creditor: name } };
  } catch (error) {
    if (error instanceof FormError) return { success: false, message: error.message };
    console.error('[savePurchaseReturn]', error);
    return { success: false, message: 'Failed to save the purchase return.' };
  }
}

/** Removes a return entered by mistake. A cheque it cancelled stays cancelled; a cash payment made with it stays. */
export async function deletePurchaseReturn(id: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return UNAUTHORIZED;
  if (!canDelete(user)) return FORBIDDEN;
  if (!isUuid(id)) return { success: false, message: 'Purchase return not found.' };
  const [row] = await sql`
    DELETE FROM purchase_returns r USING purchases p, entities e
    WHERE r.id = ${id} AND p.id = r.purchase_id AND e.id = p.entity_id
    RETURNING r.amount, r.purchase_id, p.grn_number, e.name`;
  if (!row) return { success: false, message: 'Purchase return not found.' };
  await logAudit({ table: 'purchase_returns', recordId: id, action: 'DELETE', user, summary: `Deleted purchase return ${formatAmount(row.amount)} on GRN ${row.grn_number ?? ''} (${row.name})` });
  await logAudit({ table: 'purchases', recordId: row.purchase_id, action: 'RETURN', user, summary: `Purchase return ${formatAmount(row.amount)} on GRN ${row.grn_number ?? ''} deleted` });
  revalidate();
  return { success: true, message: 'Purchase return deleted.' };
}
