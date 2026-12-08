'use client';

import { useEffect, useState } from 'react';
import { loadCreditorGrns } from '@/actions/paymentActions';
import type { CreditorGrn } from '@/lib/data/payments';

/** Loads the selected creditor's GRNs (with balances and pending cheques); `reload()` after saving. */
export function useCreditorGrns(entityId: string | undefined) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ key: string; grns: CreditorGrn[] } | null>(null);
  const key = entityId ? `${entityId}:${version}` : '';

  useEffect(() => {
    if (!entityId) return;
    let live = true;
    loadCreditorGrns(entityId).then((grns) => {
      if (live) setResult({ key: `${entityId}:${version}`, grns });
    });
    return () => {
      live = false;
    };
  }, [entityId, version]);

  // Keep showing the previous list while reloading the same creditor.
  const sameCreditor = !!entityId && !!result?.key.startsWith(`${entityId}:`);
  return {
    grns: sameCreditor ? result!.grns : [],
    loading: !!entityId && result?.key !== key,
    reload: () => setVersion((v) => v + 1),
  };
}
