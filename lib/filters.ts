import { formatDate, isMonthKey, monthLabel } from '@/lib/dates';
import { parseSort } from '@/lib/sort';
import { STATUSES_FOR, STATUS_LABEL, type ChequeFilters, type ChequeStatus, type TransactionType } from '@/types';

type RawParams = Record<string, string | string[] | undefined> | URLSearchParams;

export function pick(params: RawParams, key: string): string | undefined {
  if (params instanceof URLSearchParams) return params.get(key) ?? undefined;
  const v = params[key];
  return Array.isArray(v) ? v[0] : v;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function pickAll(params: RawParams, key: string): string[] {
  if (params instanceof URLSearchParams) return params.getAll(key);
  const v = params[key];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

export const isUuid = (v: string | undefined | null): v is string => !!v && UUID_RE.test(v);
export const isDateKey = (v: string | undefined | null): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Register columns that can be sorted (see CHEQUE_ORDER in lib/data/cheques.ts). */
export const CHEQUE_SORT_KEYS = ['grn', 'entity', 'cheque_number', 'cheque_date', 'amount', 'status', 'entry_date'] as const;

/** Parse and whitelist register filters from URL search params. */
export function parseChequeFilters(params: RawParams, type: TransactionType): ChequeFilters {
  const status = pick(params, 'status');
  const q = pick(params, 'q')?.trim().slice(0, 100);
  const bank = pick(params, 'bank')?.trim().slice(0, 100);
  const sort = parseSort(params, CHEQUE_SORT_KEYS);
  return {
    type,
    q: q || undefined,
    status: STATUSES_FOR[type].includes(status as ChequeStatus) ? (status as ChequeStatus) : 'ALL',
    entityIds: ((ids) => (ids.length ? ids : undefined))([...new Set(pickAll(params, 'entity').filter(isUuid))].slice(0, 200)),
    month: isMonthKey(pick(params, 'month')) ? pick(params, 'month') : undefined,
    from: isDateKey(pick(params, 'from')) ? pick(params, 'from') : undefined,
    to: isDateKey(pick(params, 'to')) ? pick(params, 'to') : undefined,
    bank: bank || undefined,
    ...(sort.sort && { sort: sort.sort, dir: sort.dir }),
  };
}

export function filtersToQuery(filters: Partial<ChequeFilters>): string {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.status && filters.status !== 'ALL') params.set('status', filters.status);
  for (const id of filters.entityIds ?? []) params.append('entity', id);
  if (filters.month) params.set('month', filters.month);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.bank) params.set('bank', filters.bank);
  if (filters.sort) {
    params.set('sort', filters.sort);
    params.set('dir', filters.dir ?? 'asc');
  }
  return params.toString();
}

/**
 * With a status chosen, the register's month and From/To filters use the date the cheque reached
 * that status (e.g. the returned date for Returned), not the cheque date.
 */
export const STATUS_DATE_LABEL: Partial<Record<ChequeStatus, string>> = {
  DEPOSITED: 'Deposited date',
  CREDITED: 'Credited date',
  RETURNED: 'Returned date',
  CLEARED: 'Cleared date',
  CANCELLED: 'Cancelled date',
};

export const dateFilterLabel = (status?: ChequeStatus | 'ALL') =>
  (status && status !== 'ALL' && STATUS_DATE_LABEL[status]) || 'Cheque date';

export function buildFilterLabel(filters: ChequeFilters, entityName?: string): string {
  const parts: string[] = [];
  if (filters.status && filters.status !== 'ALL') parts.push(STATUS_LABEL[filters.status]);
  if (entityName) parts.push(entityName);
  if (filters.month) parts.push(monthLabel(filters.month));
  if (filters.from || filters.to) {
    parts.push(`${filters.from ? formatDate(filters.from) : '…'} – ${filters.to ? formatDate(filters.to) : '…'}`);
  }
  if ((filters.month || filters.from || filters.to) && STATUS_DATE_LABEL[filters.status as ChequeStatus]) {
    parts.push(`by ${dateFilterLabel(filters.status).toLowerCase()}`);
  }
  if (filters.bank) parts.push(filters.bank);
  if (filters.q) parts.push(`"${filters.q}"`);
  return parts.length > 0 ? parts.join(' · ') : 'All cheques';
}
