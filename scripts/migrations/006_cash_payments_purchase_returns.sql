-- Migration 006: cash payments to creditors and purchase returns against GRNs.
--   * purchase_returns: a full or partial return of goods against an original GRN, on its own date.
--     The original purchase is never changed or deleted, so historical purchase figures stay as they were.
--   * cash_payments: cash paid to a creditor (e.g. On Approval creditors), optionally against a GRN,
--     and optionally recorded together with a purchase return (the remaining payable paid in cash).
--   * A GRN's remaining payable = amount − returns − live (not cancelled) cheques − cash payments.

CREATE TABLE purchase_returns (
  id                       UUID           PRIMARY KEY DEFAULT uuid_generate_v4(),
  purchase_id              UUID           NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  return_date              DATE           NOT NULL,
  amount                   NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  remarks                  TEXT,
  -- The creditor cheque cancelled because of this return, if any.
  cancelled_transaction_id UUID           REFERENCES transactions(id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  created_by               UUID           REFERENCES users(id),
  updated_at               TIMESTAMPTZ,
  updated_by               UUID           REFERENCES users(id)
);
CREATE INDEX idx_purchase_returns_purchase ON purchase_returns(purchase_id);
CREATE INDEX idx_purchase_returns_date     ON purchase_returns(return_date);

CREATE TABLE cash_payments (
  id                 UUID           PRIMARY KEY DEFAULT uuid_generate_v4(),
  entity_id          UUID           NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  purchase_id        UUID           REFERENCES purchases(id) ON DELETE RESTRICT,
  purchase_return_id UUID           REFERENCES purchase_returns(id) ON DELETE SET NULL,
  payment_date       DATE           NOT NULL,
  amount             NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  reference          VARCHAR(100),
  remarks            TEXT,
  created_at         TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  created_by         UUID           REFERENCES users(id),
  updated_at         TIMESTAMPTZ,
  updated_by         UUID           REFERENCES users(id)
);
CREATE INDEX idx_cash_payments_entity   ON cash_payments(entity_id);
CREATE INDEX idx_cash_payments_purchase ON cash_payments(purchase_id);
CREATE INDEX idx_cash_payments_date     ON cash_payments(payment_date);
