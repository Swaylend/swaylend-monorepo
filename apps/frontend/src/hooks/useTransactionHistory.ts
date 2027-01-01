import { appConfig } from '@/configs';
import {
  type UserTransactionEvent,
  getUserTransactions,
} from '@/lib/queries/getUserTransactions';
import { useAccount } from '@fuels/react';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { useCallback } from 'react';

dayjs.extend(utc);

export const TX_HISTORY_PAGE_SIZE = 10;

export type TransactionHistoryRow = {
  id: string;
  market: string;
  date: string;
  transactionHash: string;
  token: string;
  amount: string;
  eventType: string;
};

const toRow = (event: UserTransactionEvent): TransactionHistoryRow => ({
  id: event.id,
  market: event.market,
  date: dayjs.unix(event.timestamp).utc().format('DD/MM/YYYY HH:mm:ss'),
  transactionHash: event.transactionHash,
  token: event.token,
  amount: event.amount,
  eventType: event.eventType,
});

/**
 * Shared query options so `useTransactionHistory` and `useTotalTransactionCount`
 * hit the same react-query cache entry (one network round trip, consistent
 * count and rows) and only differ in how they `select` from it.
 *
 * The page slice happens client-side: the list interleaves two Envio entities
 * across every configured market, which no single GraphQL `offset` can express.
 */
export const userTransactionEventsQueryOptions = (
  account: string | null | undefined
) => ({
  queryKey: ['userTransactionEvents', account] as const,
  queryFn: async (): Promise<TransactionHistoryRow[]> => {
    if (!account) return [];

    const perMarket = await Promise.all(
      Object.keys(appConfig.markets).map((market) =>
        getUserTransactions(account, market)
      )
    );

    return perMarket
      .flat()
      .sort((a, b) =>
        a.timestamp === b.timestamp
          ? b.id.localeCompare(a.id)
          : b.timestamp - a.timestamp
      )
      .map(toRow);
  },
  enabled: !!account,
});

export const useTransactionHistory = (page: number) => {
  const { account } = useAccount();

  const select = useCallback(
    (rows: TransactionHistoryRow[]) =>
      rows.slice(
        (page - 1) * TX_HISTORY_PAGE_SIZE,
        page * TX_HISTORY_PAGE_SIZE
      ),
    [page]
  );

  return useQuery({
    ...userTransactionEventsQueryOptions(account),
    select,
  });
};
