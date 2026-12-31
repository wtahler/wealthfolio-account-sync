import type { AddonContext } from "@wealthfolio/addon-sdk";

const TSP_URL =
  "https://raw.githubusercontent.com/CAshad0w/tsp-share-price-history/main/data/tsp-share-price-history.csv";

const BATCH_SIZE = 50;

export interface BackfillResult {
  imported: number;
  skipped: number;
  remaining: number;
}

export async function backfillTspPrices(
  ctx: AddonContext,
): Promise<BackfillResult> {
  const response = await ctx.api.network.request({
    url: TSP_URL,
    method: "GET",
  });

  if (response.status !== 200) {
    throw new Error(`TSP download failed: HTTP ${response.status}`);
  }

  const lines = response.body
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);

  const headers = lines[0].split(",").map(
    (h) => h.trim().replace(/^"|"$/g, ""),
  );

  const dateIndex = headers.indexOf("Date");
  const priceIndex = headers.indexOf("C Fund");

  if (dateIndex < 0 || priceIndex < 0) {
    throw new Error("TSP CSV missing Date or C Fund column");
  }

  const prices = lines.slice(1)
    .map((line) => {
      const fields = line.split(",");

      return {
        date: fields[dateIndex]?.trim(),
        price: Number(fields[priceIndex]),
      };
    })
    .filter(
      (p) =>
        /^\d{4}-\d{2}-\d{2}$/.test(p.date ?? "") &&
        Number.isFinite(p.price) &&
        p.price > 0,
    )
    .sort((a, b) => a.date.localeCompare(b.date));

  // Locate the existing TSPC holding.
  const accounts = await ctx.api.accounts.getAll();

  let assetId: string | undefined;

  for (const account of accounts) {
    const holdings = await ctx.api.portfolio.getHoldings(account.id);

    const holding = holdings.find(
      (h) => h.instrument?.symbol?.toUpperCase() === "TSPC",
    );

    if (holding?.instrument?.id) {
      assetId = holding.instrument.id;
      break;
    }
  }

  if (!assetId) {
    throw new Error("TSPC holding not found");
  }

  const history = await ctx.api.quotes.getHistory(assetId);

  const existingDates = new Set(
    history.map((q) => q.timestamp.slice(0, 10)),
  );

  const missing = prices.filter(
    (p) => !existingDates.has(p.date),
  );

  let imported = 0;

  for (const item of missing.slice(0, BATCH_SIZE)) {
    const timestamp = `${item.date}T21:00:00Z`;

    await ctx.api.quotes.update(assetId, {
      id: crypto.randomUUID(),
      assetId,
      timestamp,
      createdAt: timestamp,
      dataSource: "MANUAL",
      open: item.price,
      high: item.price,
      low: item.price,
      close: item.price,
      adjclose: item.price,
      volume: 0,
      currency: "USD",
    });

    imported++;
  }

  return {
    imported,
    skipped: prices.length - missing.length,
    remaining: Math.max(0, missing.length - imported),
  };
}
