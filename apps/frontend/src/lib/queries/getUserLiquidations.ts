import { appConfig } from '@/configs';

export const GetUserLiquidationsDocument = /* GraphQL */ `
  query GetUserLiquidations($account: String!) {
    LiquidationEvent(
      where: { liquidated_id: { _eq: $account } }
      order_by: [{ timestamp: desc }, { id: desc }]
    ) {
      id
      timestamp
      transactionHash
    }
  }
`;

type LiquidationEventRow = {
  id: string;
  timestamp: number;
  transactionHash?: string | null;
};

type GetUserLiquidationsQuery = {
  LiquidationEvent: LiquidationEventRow[];
};

export type UserLiquidationEvent = {
  id: string;
  market: string;
  timestamp: number;
  transactionHash: string;
};

export const getUserLiquidations = async (
  account: string,
  market: string
): Promise<UserLiquidationEvent[]> => {
  const url = appConfig.markets[market]?.graphqlUrl;

  if (!url) return [];

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: GetUserLiquidationsDocument,
      variables: {
        account,
      },
    }),
  });

  if (!response.ok) {
    throw new Error('Failed to fetch liquidation history.');
  }

  const jsonResponse = await response.json();

  if (!jsonResponse.data) {
    throw new Error('Failed to fetch liquidation history.');
  }

  const data = jsonResponse.data as GetUserLiquidationsQuery;

  return (data.LiquidationEvent ?? []).map((row) => ({
    id: row.id,
    market,
    timestamp: row.timestamp,
    // Event ids are `{transactionId}_{logIndex}`, so the hash is recoverable
    // if the indexer has not yet been redeployed with `transactionHash`.
    transactionHash: row.transactionHash ?? row.id.split('_')[0],
  }));
};
