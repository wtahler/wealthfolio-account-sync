import type { AddonContext } from "@wealthfolio/addon-sdk";

const TSP_URL = "https://raw.githubusercontent.com/CAshad0w/tsp-share-price-history/main/data/tsp-share-price-history.csv";
const BATCH_SIZE = 200;

export interface BackfillProgress {
  total: number;
  completed: number;
  imported: number;
  skipped: number;
  remaining: number;
  percent: number;
  cancelled: boolean;
}

export async function backfillTspPrices(
  ctx: AddonContext,
  onProgress: (progress: BackfillProgress) => void,
  shouldCancel: () => boolean = () => false,
): Promise<BackfillProgress> {
  const response = await ctx.api.network.request({ url: TSP_URL, method: "GET" });
  if (response.status !== 200) throw new Error(`TSP download failed: HTTP ${response.status}`);
  const lines = response.body.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
  const dateIndex = headers.indexOf("Date");
  const priceIndex = headers.indexOf("C Fund");
  if (dateIndex < 0 || priceIndex < 0) throw new Error("TSP CSV missing Date or C Fund column");

  const byDate = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const fields = line.split(",");
    const date = fields[dateIndex]?.trim();
    const price = Number(fields[priceIndex]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") && Number.isFinite(price) && price > 0) {
      byDate.set(date, price);
    }
  }
  const prices = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (!prices.length) throw new Error("No valid C Fund prices found");

  const accounts = await ctx.api.accounts.getAll();
  let assetId: string | undefined;
  for (const account of accounts) {
    const holdings = await ctx.api.portfolio.getHoldings(account.id);
    const holding = holdings.find(h => h.instrument?.symbol?.toUpperCase() === "TSPC");
    if (holding?.instrument?.id) { assetId = holding.instrument.id; break; }
  }
  if (!assetId) throw new Error("TSPC holding not found");

  const history = await ctx.api.quotes.getHistory(assetId);
  const existingDates = new Set(history.map(q => q.timestamp.slice(0, 10)));
  const missing = prices.filter(([date]) => !existingDates.has(date));
  const total = prices.length;
  const skipped = total - missing.length;
  let imported = 0;

  const report = (cancelled = false): BackfillProgress => {
    const completed = skipped + imported;
    const progress = {
      total, completed, imported, skipped,
      remaining: total - completed,
      percent: Math.round((completed / total) * 100),
      cancelled,
    };
    onProgress(progress);
    return progress;
  };
  report();

  for (let offset = 0; offset < missing.length; offset += BATCH_SIZE) {
    const batch = missing.slice(offset, offset + BATCH_SIZE);
    for (const [date, price] of batch) {
      if (shouldCancel()) return report(true);
      const timestamp = `${date}T21:00:00Z`;
      try {
        await ctx.api.quotes.update(assetId, {
          id: crypto.randomUUID(), assetId, timestamp, createdAt: timestamp,
          dataSource: "MANUAL", open: price, high: price, low: price,
          close: price, adjclose: price, volume: 0, currency: "USD",
        });
      } catch (error) {
        report();
        throw new Error(`TSPC quote failed on ${date} after ${imported} imports: ${error instanceof Error ? error.message : String(error)}`);
      }
      imported++;
      report();
    }
    // Yield to the UI between groups of 200 writes.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return report();
}
