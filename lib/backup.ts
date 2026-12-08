import 'server-only';
import { query, transaction } from '@/lib/db';
import { LINK_UNLINKED_CHEQUES } from '@/lib/data/grns';

// Full data backup as JSON (customers/creditors, cheques, purchases, users without password
// hashes, and the audit log). Restore replaces customers/creditors, cheques and purchases.

export const BACKUP_APP = 'mds-cheque-management';
export const BACKUP_VERSION = 1;

const ENTITY_COLS = ['id', 'name', 'type', 'address', 'contact_number', 'email', 'credit_terms', 'opening_balance', 'remarks', 'is_active', 'created_at', 'created_by', 'updated_at', 'updated_by'];
const CHEQUE_COLS = ['id', 'transaction_type', 'entity_id', 'cheque_number', 'cheque_date', 'amount', 'bank_name', 'grn_number', 'remarks', 'entry_date', 'deposited_date', 'cleared_date', 'returned_date', 'cancelled_date', 'created_at', 'created_by', 'updated_at', 'updated_by'];
const CHEQUE_GRN_COLS = ['transaction_id', 'purchase_id', 'amount'];
const CHEQUE_NUMBER_COLS = ['id', 'cheque_number', 'bank_name', 'entity_id', 'issued_date', 'created_at', 'created_by', 'book_start', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at', 'updated_by'];
const PURCHASE_RETURN_COLS = ['id', 'purchase_id', 'return_date', 'amount', 'remarks', 'cancelled_transaction_id', 'created_at', 'created_by', 'updated_at', 'updated_by'];
const CASH_PAYMENT_COLS = ['id', 'entity_id', 'purchase_id', 'purchase_return_id', 'payment_date', 'amount', 'reference', 'remarks', 'created_at', 'created_by', 'updated_at', 'updated_by'];
const PURCHASE_COLS = ['id', 'entity_id', 'grn_number', 'invoice_number', 'purchase_date', 'amount', 'remarks', 'created_at', 'created_by', 'updated_at', 'updated_by'];

export interface Backup {
  app: string;
  version: number;
  created_at: string;
  counts: Record<string, number>;
  tables: {
    entities: Record<string, unknown>[];
    transactions: Record<string, unknown>[];
    purchases: Record<string, unknown>[];
    /** Missing in backups taken before GRN links existed. */
    cheque_grns?: Record<string, unknown>[];
    /** Missing in backups taken before the blank-cheque register existed. */
    cheque_numbers?: Record<string, unknown>[];
    /** Missing in backups taken before purchase returns / cash payments existed. */
    purchase_returns?: Record<string, unknown>[];
    cash_payments?: Record<string, unknown>[];
    users?: Record<string, unknown>[];
    audit_log?: Record<string, unknown>[];
  };
}

export async function createBackup(): Promise<Backup> {
  const [entities, transactions, purchases, chequeGrns, chequeNumbers, purchaseReturns, cashPayments, users, audit] = await Promise.all([
    query(`SELECT ${ENTITY_COLS.join(', ')} FROM entities ORDER BY created_at`),
    query(`SELECT ${CHEQUE_COLS.join(', ')} FROM transactions ORDER BY created_at`),
    query(`SELECT ${PURCHASE_COLS.join(', ')} FROM purchases ORDER BY created_at`),
    query(`SELECT ${CHEQUE_GRN_COLS.join(', ')} FROM cheque_grns`),
    query(`SELECT ${CHEQUE_NUMBER_COLS.join(', ')} FROM cheque_numbers ORDER BY created_at`),
    query(`SELECT ${PURCHASE_RETURN_COLS.join(', ')} FROM purchase_returns ORDER BY created_at`),
    query(`SELECT ${CASH_PAYMENT_COLS.join(', ')} FROM cash_payments ORDER BY created_at`),
    query(`SELECT id, username, full_name, role, is_active, created_at FROM users ORDER BY created_at`),
    query(`SELECT * FROM audit_log ORDER BY id`),
  ]);
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    counts: {
      entities: entities.length,
      transactions: transactions.length,
      purchases: purchases.length,
      cheque_grns: chequeGrns.length,
      cheque_numbers: chequeNumbers.length,
      purchase_returns: purchaseReturns.length,
      cash_payments: cashPayments.length,
      users: users.length,
      audit_log: audit.length,
    },
    tables: { entities, transactions, purchases, cheque_grns: chequeGrns, cheque_numbers: chequeNumbers, purchase_returns: purchaseReturns, cash_payments: cashPayments, users, audit_log: audit },
  };
}

export function validateBackup(data: unknown): data is Backup {
  const b = data as Backup;
  return (
    !!b &&
    b.app === BACKUP_APP &&
    b.version === BACKUP_VERSION &&
    Array.isArray(b.tables?.entities) &&
    Array.isArray(b.tables?.transactions) &&
    Array.isArray(b.tables?.purchases)
  );
}

/** Replace customers/creditors, cheques and purchases with the backup's contents, atomically. */
export async function restoreBackup(b: Backup): Promise<void> {
  // Keep user references only where that user still exists.
  const col = (c: string) =>
    c === 'created_by' || c === 'updated_by' || c === 'cancelled_by' ? `(SELECT u.id FROM users u WHERE u.id = r.${c})` : `r.${c}`;
  const insert = (table: string, cols: string[]) =>
    `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map(col).join(', ')} FROM json_populate_recordset(NULL::${table}, $1::json) r`;

  await transaction([
    { text: 'DELETE FROM cash_payments', params: [] },
    { text: 'DELETE FROM purchase_returns', params: [] },
    { text: 'DELETE FROM cheque_numbers', params: [] },
    { text: 'DELETE FROM transactions', params: [] },
    { text: 'DELETE FROM purchases', params: [] },
    { text: 'DELETE FROM entities', params: [] },
    { text: insert('entities', ENTITY_COLS), params: [JSON.stringify(b.tables.entities)] },
    { text: insert('transactions', CHEQUE_COLS), params: [JSON.stringify(b.tables.transactions)] },
    { text: insert('purchases', PURCHASE_COLS), params: [JSON.stringify(b.tables.purchases)] },
    ...(b.tables.cheque_grns?.length
      ? [{ text: insert('cheque_grns', CHEQUE_GRN_COLS), params: [JSON.stringify(b.tables.cheque_grns)] }]
      : []),
    ...(b.tables.cheque_numbers?.length
      ? [{ text: insert('cheque_numbers', CHEQUE_NUMBER_COLS), params: [JSON.stringify(b.tables.cheque_numbers)] }]
      : []),
    ...(b.tables.purchase_returns?.length
      ? [{ text: insert('purchase_returns', PURCHASE_RETURN_COLS), params: [JSON.stringify(b.tables.purchase_returns)] }]
      : []),
    ...(b.tables.cash_payments?.length
      ? [{ text: insert('cash_payments', CASH_PAYMENT_COLS), params: [JSON.stringify(b.tables.cash_payments)] }]
      : []),
    // Older backups have no GRN links: link their creditor cheques now.
    { text: LINK_UNLINKED_CHEQUES, params: [] },
  ]);
}
