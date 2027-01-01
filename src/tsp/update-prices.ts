import type { AddonContext } from "@wealthfolio/addon-sdk";
import {
  findTspHoldings,
  parseTspColumn,
  TSP_FUNDS,
  TSP_URL,
  type TspFundConfig,
} from "./funds";

export interface TspPriceUpdateOutcome {
  fund: TspFundConfig;
  note?: string;
  error?: string;
}

/**
 * Download the TSP CSV once, locate held TSP funds (TSPC, TSPL2050, TSPL2055),
 * and update the latest quote for each held fund. Funds not currently held in
 * any account are skipped without failing the sync.
 */
export async function updateTspPrices(
  ctx: AddonContext,
): Promise<TspPriceUpdateOutcome[]> {
  const holdings = await findTspHoldings(
    ctx,
    TSP_FUNDS.map((f) => f.symbol),
  );

  const heldFunds = TSP_FUNDS.filter((f) =>
    holdings.has(f.symbol.toUpperCase()),
  );
  if (!heldFunds.length) {
    return [];
  }

  const response = await ctx.api.network.request({
    url: TSP_URL,
    method: "GET",
    headers: {
      Accept: "text/csv,text/plain,*/*",
      "User-Agent": "Mozilla/5.0",
    },
  });

  if (response.status !== 200) {
    throw new Error(`TSP price download failed: HTTP ${response.status}`);
  }

  const outcomes: TspPriceUpdateOutcome[] = [];

  for (const fund of heldFunds) {
    const holding = holdings.get(fund.symbol.toUpperCase())!;
    try {
      const prices = parseTspColumn(response.body, fund.csvColumn);
      if (!prices.length) {
        throw new Error(`No valid ${fund.label} prices found`);
      }

      const latest = prices[prices.length - 1];
      const ageDays =
        (Date.now() - new Date(`${latest.date}T00:00:00Z`).getTime()) /
        86_400_000;

      if (ageDays > 5) {
        throw new Error(
          `TSP mirror is stale: latest ${fund.symbol} price is from ${latest.date}`,
        );
      }

      const history = await ctx.api.quotes.getHistory(holding.assetId);
      const existing = history.find(
        (q) => q.timestamp.slice(0, 10) === latest.date,
      );

      if (existing && existing.close === latest.price) {
        outcomes.push({
          fund,
          note: `${fund.symbol} already current: $${latest.price.toFixed(4)} (${latest.date})`,
        });
        continue;
      }

      const timestamp = `${latest.date}T21:00:00Z`;
      const id = existing?.id ?? `${holding.assetId}_${latest.date}_MANUAL`;

      await ctx.api.quotes.update(holding.assetId, {
        id,
        assetId: holding.assetId,
        timestamp,
        createdAt: existing?.createdAt ?? timestamp,
        dataSource: "MANUAL",
        open: latest.price,
        high: latest.price,
        low: latest.price,
        close: latest.price,
        adjclose: latest.price,
        volume: 0,
        currency: "USD",
      });

      outcomes.push({
        fund,
        note: `${fund.symbol} updated: $${latest.price.toFixed(4)} (${latest.date})`,
      });
    } catch (error) {
      outcomes.push({
        fund,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return outcomes;
}
