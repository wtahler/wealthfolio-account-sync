import type { AddonContext } from "@wealthfolio/addon-sdk";
import {
  findTspHoldings,
  ISO_DATE,
  parseTspColumn,
  TSP_URL,
  type TspFundConfig,
} from "./funds";

// QuotesAPI has no bulk import method; each update() queues a portfolio recalculation job.
// Yield to the UI periodically so long runs stay responsive.
const YIELD_EVERY = 200;
const REPORT_EVERY = 25;

export interface BackfillProgress {
  symbol: string;
  label: string;
  total: number;
  completed: number;
  imported: number;
  skipped: number;
  remaining: number;
  percent: number;
  cancelled: boolean;
  startDate: string | null;
}

export async function backfillTspPrices(
  ctx: AddonContext,
  fund: TspFundConfig,
  onProgress: (progress: BackfillProgress) => void,
  shouldCancel: () => boolean = () => false,
  startDate?: string,
): Promise<BackfillProgress> {
  const explicitStart = startDate?.trim() ? startDate.trim() : null;
  if (explicitStart && !ISO_DATE.test(explicitStart)) {
    throw new Error(
      `Invalid start date: ${explicitStart} (expected YYYY-MM-DD)`,
    );
  }

  const response = await ctx.api.network.request({
    url: TSP_URL,
    method: "GET",
  });
  if (response.status !== 200) {
    throw new Error(`TSP download failed: HTTP ${response.status}`);
  }

  const holdings = await findTspHoldings(ctx, [fund.symbol]);
  const holding = holdings.get(fund.symbol.toUpperCase());
  if (!holding) {
    throw new Error(`${fund.symbol} holding or transaction not found`);
  }

  const effectiveStart = explicitStart ?? holding.earliestDate;
  const prices = parseTspColumn(response.body, fund.csvColumn, effectiveStart);
  if (!prices.length) {
    throw new Error(
      effectiveStart
        ? `No valid ${fund.label} prices found on or after ${effectiveStart}`
        : `No valid ${fund.label} prices found`,
    );
  }

  const history = await ctx.api.quotes.getHistory(holding.assetId);
  const existingDates = new Set(history.map((q) => q.timestamp.slice(0, 10)));
  const missing = prices.filter((p) => !existingDates.has(p.date));
  const total = prices.length;
  const skipped = total - missing.length;
  let imported = 0;

  const report = (cancelled = false): BackfillProgress => {
    const completed = skipped + imported;
    const progress: BackfillProgress = {
      symbol: fund.symbol,
      label: fund.label,
      total,
      completed,
      imported,
      skipped,
      remaining: total - completed,
      percent: Math.round((completed / total) * 100),
      cancelled,
      startDate: effectiveStart,
    };
    onProgress(progress);
    return progress;
  };
  report();

  for (let offset = 0; offset < missing.length; offset += YIELD_EVERY) {
    const batch = missing.slice(offset, offset + YIELD_EVERY);
    for (const { date, price } of batch) {
      if (shouldCancel()) return report(true);
      const timestamp = `${date}T21:00:00Z`;
      const id = `${holding.assetId}_${date}_MANUAL`;
      try {
        await ctx.api.quotes.update(holding.assetId, {
          id,
          assetId: holding.assetId,
          timestamp,
          createdAt: timestamp,
          dataSource: "MANUAL",
          open: price,
          high: price,
          low: price,
          close: price,
          adjclose: price,
          volume: 0,
          currency: "USD",
        });
      } catch (error) {
        report();
        throw new Error(
          `${fund.symbol} quote failed on ${date} after ${imported} imports: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      imported++;
      if (imported % REPORT_EVERY === 0) report();
    }
    report();
    // Yield to the UI between chunks.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  return report();
}
