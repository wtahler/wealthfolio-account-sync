import type { AddonContext, Holding } from "@wealthfolio/addon-sdk";

const TSP_URL = "https://raw.githubusercontent.com/CAshad0w/tsp-share-price-history/main/data/tsp-share-price-history.csv";
// QuotesAPI has no bulk import method; each update() queues a portfolio recalculation job.
// Yield to the UI periodically so long runs stay responsive.
const YIELD_EVERY = 200;
const REPORT_EVERY = 25;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface BackfillProgress {
  total: number;
  completed: number;
  imported: number;
  skipped: number;
  remaining: number;
  percent: number;
  cancelled: boolean;
  startDate: string | null;
}

function toIsoDate(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const iso = value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
  return ISO_DATE.test(iso) ? iso : null;
}

function stripQuotes(value: string | undefined): string {
  return (value ?? "").trim().replace(/^"|"$/g, "");
}

function earliestHoldingDate(holding: Holding): string | null {
  const dates: string[] = [];
  const openDate = toIsoDate(holding.openDate);
  if (openDate) dates.push(openDate);
  for (const lot of holding.lots ?? []) {
    const acquired = toIsoDate(lot.acquisitionDate);
    if (acquired) dates.push(acquired);
  }
  if (!dates.length) return null;
  dates.sort();
  return dates[0];
}

export async function backfillTspPrices(
  ctx: AddonContext,
  onProgress: (progress: BackfillProgress) => void,
  shouldCancel: () => boolean = () => false,
  startDate?: string,
): Promise<BackfillProgress> {
  const explicitStart = startDate?.trim() ? startDate.trim() : null;
  if (explicitStart && !ISO_DATE.test(explicitStart)) {
    throw new Error(`Invalid start date: ${explicitStart} (expected YYYY-MM-DD)`);
  }

  const response = await ctx.api.network.request({ url: TSP_URL, method: "GET" });
  if (response.status !== 200) throw new Error(`TSP download failed: HTTP ${response.status}`);
  const lines = response.body.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const headers = lines[0].split(",").map(stripQuotes);
  const dateIndex = headers.findIndex(h => h.toLowerCase() === "date");
  const priceIndex = headers.findIndex(h => h.toLowerCase() === "c fund");
  if (dateIndex < 0 || priceIndex < 0) throw new Error("TSP CSV missing Date or C Fund column");

  const accounts = await ctx.api.accounts.getAll();
  let assetId: string | undefined;
  let detectedStart: string | null = null;
  for (const account of accounts) {
    const holdings = await ctx.api.portfolio.getHoldings(account.id);
    const holding = holdings.find(h => h.instrument?.symbol?.toUpperCase() === "TSPC");
    if (!holding?.instrument?.id) continue;
    if (!assetId) assetId = holding.instrument.id;
    const candidate = earliestHoldingDate(holding);
    if (candidate && (!detectedStart || candidate < detectedStart)) {
      detectedStart = candidate;
    }
  }
  if (!assetId) throw new Error("TSPC holding not found");

  const effectiveStart = explicitStart ?? detectedStart;

  const byDate = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const fields = line.split(",");
    const date = stripQuotes(fields[dateIndex]);
    const price = Number(stripQuotes(fields[priceIndex]));
    if (ISO_DATE.test(date) && Number.isFinite(price) && price > 0) {
      if (effectiveStart && date < effectiveStart) continue;
      byDate.set(date, price);
    }
  }
  const prices = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (!prices.length) {
    throw new Error(
      effectiveStart
        ? `No valid C Fund prices found on or after ${effectiveStart}`
        : "No valid C Fund prices found",
    );
  }

  const history = await ctx.api.quotes.getHistory(assetId);
  const existingDates = new Set(history.map(q => q.timestamp.slice(0, 10)));
  const missing = prices.filter(([date]) => !existingDates.has(date));
  const total = prices.length;
  const skipped = total - missing.length;
  let imported = 0;

  const report = (cancelled = false): BackfillProgress => {
    const completed = skipped + imported;
    const progress: BackfillProgress = {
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
    for (const [date, price] of batch) {
      if (shouldCancel()) return report(true);
      const timestamp = `${date}T21:00:00Z`;
      const id = `${assetId}_${date}_MANUAL`;
      try {
        await ctx.api.quotes.update(assetId, {
          id,
          assetId,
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
        throw new Error(`TSPC quote failed on ${date} after ${imported} imports: ${error instanceof Error ? error.message : String(error)}`);
      }
      imported++;
      if (imported % REPORT_EVERY === 0) report();
    }
    report();
    // Yield to the UI between chunks.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return report();
}
