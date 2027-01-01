import { appConfig } from '@/configs';
import { getUserLiquidations } from '@/lib/queries/getUserLiquidations';
import { useAccount } from '@fuels/react';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

export type LiquidationHistoryRow = {
  id: string;
  market: string;
  date: string;
  transactionHash: string;
};

export const useLiquidationHistory = () => {
  const { account } = useAccount();

  return useQuery({
    queryKey: ['liquidationHistory', account],
    queryFn: async (): Promise<LiquidationHistoryRow[]> => {
      if (!account) return [];

      const perMarket = await Promise.all(
        Object.keys(appConfig.markets).map((market) =>
          getUserLiquidations(account, market)
        )
      );

      return perMarket
        .flat()
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((event) => ({
          id: event.id,
          market: event.market,
          date: dayjs.unix(event.timestamp).utc().format('DD/MM/YYYY HH:mm:ss'),
          transactionHash: event.transactionHash,
        }));
    },
    enabled: !!account,
  });
};
