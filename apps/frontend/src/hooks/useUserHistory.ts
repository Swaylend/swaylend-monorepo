import { useAccount } from '@fuels/react';
import { useQuery } from '@tanstack/react-query';

/**
 * Daily USD history of the connected user's position.
 *
 * This used to issue a Sentio ClickHouse query directly from the browser.
 * Sentio is gone, and the replacement needs both the Envio indexer and the
 * Stork credential, so the query lives in `/api/user-history` and this hook
 * just fetches it.
 */

export type UserHistoryPoint = {
  timestamp: number;
  suppliedValueUsd: number;
  borrowedValueUsd: number;
  collateralValueUsd: number;
};

export const useUserHistory = () => {
  const { account } = useAccount();

  return useQuery({
    queryKey: ['userHistory', account],
    queryFn: async (): Promise<UserHistoryPoint[]> => {
      // Unreachable while `enabled` is false, but an empty series rather than
      // null keeps the hook's type aligned with what `UserHistoryChart` takes.
      if (!account) return [];

      const response = await fetch(
        `/api/user-history?account=${encodeURIComponent(account)}`
      );

      if (!response.ok) {
        throw new Error('Failed to fetch user history.');
      }

      return (await response.json()) as UserHistoryPoint[];
    },
    enabled: !!account,
    // The series is one point per UTC day, so there is nothing to gain from
    // refetching it on every focus.
    staleTime: 5 * 60_000,
  });
};
