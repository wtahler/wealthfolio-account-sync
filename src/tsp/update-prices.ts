import type { AddonContext } from "@wealthfolio/addon-sdk";

const TSP_URL =
  "https://raw.githubusercontent.com/CAshad0w/tsp-share-price-history/main/data/tsp-share-price-history.csv";

interface TspPrice {
  date: string;
  price: number;
}

function parseTspCsv(csv: string): TspPrice {
  const lines = csv
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);

  const headers = lines[0]
    .split(",")
    .map((h) => h.trim().replace(/^"|"$/g, ""));

  const dateIndex = headers.findIndex(
    (h) => h.toLowerCase() === "date",
  );

  const priceIndex = headers.findIndex(
    (h) => h.toLowerCase() === "c fund",
  );

  if (dateIndex < 0 || priceIndex < 0) {
    throw new Error(
      `Unexpected TSP CSV columns: ${headers.join(", ")}`,
    );
  }

  const prices: TspPrice[] = [];

  for (const line of lines.slice(1)) {
    const fields = line.split(",");

    const date = fields[dateIndex]?.trim();
    const price = Number(fields[priceIndex]);

    if (
      /^\d{4}-\d{2}-\d{2}$/.test(date ?? "") &&
      Number.isFinite(price) &&
      price > 0
    ) {
      prices.push({ date, price });
    }
  }

  if (!prices.length) {
    throw new Error("No valid C Fund prices found");
  }

  prices.sort((a, b) => b.date.localeCompare(a.date));

  return prices[0];
}

export async function updateTspPrice(
  ctx: AddonContext,
): Promise<string> {
  const response = await ctx.api.network.request({
    url: TSP_URL,
    method: "GET",
    headers: {
      Accept: "text/csv,text/plain,*/*",
      "User-Agent": "Mozilla/5.0",
    },
  });

  if (response.status !== 200) {
    throw new Error(
      `TSP price download failed: HTTP ${response.status}`,
    );
  }

  const latest = parseTspCsv(response.body);
  const ageDays =
    (Date.now() - new Date(`${latest.date}T00:00:00Z`).getTime()) /
    86_400_000;
  
  if (ageDays > 5) {
    throw new Error(
      `TSP mirror is stale: latest price is from ${latest.date}`,
    );
  }

  // Find TSPC among the user's existing holdings.
  const accounts = await ctx.api.accounts.getAll();

  let assetId: string | undefined;

  for (const account of accounts) {
    const holdings = await ctx.api.portfolio.getHoldings(
      account.id,
    );

    const holding = holdings.find(
      (h) =>
        h.instrument?.symbol?.toUpperCase() === "TSPC",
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

  // Check whether this date already exists.
  const existing = history.find(
    (q) => q.timestamp.slice(0, 10) === latest.date,
  );

  if (existing && existing.close === latest.price) {
    return `TSPC already current: $${latest.price.toFixed(4)} (${latest.date})`;
  }

  const timestamp = `${latest.date}T00:00:00Z`;

  await ctx.api.quotes.update(assetId, {
    id: existing?.id ?? crypto.randomUUID(),
    assetId,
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

  return `TSPC updated: $${latest.price.toFixed(4)} (${latest.date})`;
}
