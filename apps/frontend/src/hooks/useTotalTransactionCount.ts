import { useAccount } from '@fuels/react';
import { useQuery } from '@tanstack/react-query';
import {
  type TransactionHistoryRow,
  userTransactionEventsQueryOptions,
} from './useTransactionHistory';

/**
 * Reuses the `useTransactionHistory` cache entry, so the count always matches
 * the rows that are actually paginated and costs no extra request.
 */
export const useTotalTransactionCount = () => {
  const { account } = useAccount();

  return useQuery({
    ...userTransactionEventsQueryOptions(account),
    select: (rows: TransactionHistoryRow[]) => rows.length,
  });
};
