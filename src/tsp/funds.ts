import type { AddonContext, Holding } from "@wealthfolio/addon-sdk";

export const TSP_URL =
  "https://raw.githubusercontent.com/CAshad0w/tsp-share-price-history/main/data/tsp-share-price-history.csv";

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface TspFundConfig {
  /** Wealthfolio ticker symbol. */
  symbol: string;
  /** Exact column name in the TSP share price history CSV (matched case-insensitively). */
  csvColumn: string;
  /** Display label for sync logs and UI. */
  label: string;
}

export const TSP_FUNDS: readonly TspFundConfig[] = [
  { symbol: "TSPC", csvColumn: "C Fund", label: "TSP C Fund" },
  { symbol: "TSPL2050", csvColumn: "L 2050", label: "TSP L 2050" },
  { symbol: "TSPL2055", csvColumn: "L 2055", label: "TSP L 2055" },
];

export interface TspPricePoint {
  date: string;
  price: number;
}

export interface TspHoldingInfo {
  assetId: string;
  earliestDate: string | null;
}

export function stripCsvQuotes(value: string | undefined): string {
  return (value ?? "").trim().replace(/^"|"$/g, "");
}

function toIsoDate(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const iso =
    value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
  return ISO_DATE.test(iso) ? iso : null;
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

/**
 * Scan all accounts once and return the resolved assetId and earliest known
 * holding date for each requested TSP ticker symbol found.
 * If a symbol is not found in active account holdings (e.g. closed positions),
 * falls back to searching historical transactions to resolve the assetId and
 * earliest transaction date.
 */
export async function findTspHoldings(
  ctx: AddonContext,
  symbols: readonly string[],
): Promise<Map<string, TspHoldingInfo>> {
  const wanted = new Set(symbols.map((s) => s.toUpperCase()));
  const found = new Map<string, TspHoldingInfo>();
  const accounts = await ctx.api.accounts.getAll();

  for (const account of accounts) {
    const holdings = await ctx.api.portfolio.getHoldings(account.id);
    for (const holding of holdings) {
      const symbol = holding.instrument?.symbol?.toUpperCase();
      const assetId = holding.instrument?.id;
      if (!symbol || !assetId || !wanted.has(symbol)) continue;

      const candidate = earliestHoldingDate(holding);
      const existing = found.get(symbol);
      if (!existing) {
        found.set(symbol, { assetId, earliestDate: candidate });
      } else if (
        candidate &&
        (!existing.earliestDate || candidate < existing.earliestDate)
      ) {
        existing.earliestDate = candidate;
      }
    }
  }

  // Fall back to historical activities for any symbols not found in active holdings (e.g. closed positions)
  for (const symbol of wanted) {
    if (found.has(symbol)) continue;

    try {
      const searchRes = await ctx.api.activities.search(
        1,
        100,
        { symbol },
        "",
        { id: "date", desc: false },
      );

      let matching = (searchRes?.data ?? []).filter(
        (a) => a.assetSymbol?.toUpperCase() === symbol && Boolean(a.assetId),
      );

      if (matching.length === 0) {
        const keywordRes = await ctx.api.activities.search(
          1,
          100,
          {},
          symbol,
          { id: "date", desc: false },
        );
        matching = (keywordRes?.data ?? []).filter(
          (a) => a.assetSymbol?.toUpperCase() === symbol && Boolean(a.assetId),
        );
      }

      if (matching.length > 0) {
        const assetId = matching[0].assetId;
        let earliestDate: string | null = null;
        for (const act of matching) {
          const d = toIsoDate(act.date);
          if (d && (!earliestDate || d < earliestDate)) {
            earliestDate = d;
          }
        }
        found.set(symbol, { assetId, earliestDate });
      }
    } catch {
      // Ignore if search fails or activity permission is not granted
    }
  }

  return found;
}

/**
 * Parse valid (date, price) rows for a single TSP CSV column, sorted
 * chronologically ascending (deduplicated by date, last row wins).
 */
export function parseTspColumn(
  csv: string,
  csvColumn: string,
  startDate?: string | null,
): TspPricePoint[] {
  const lines = csv
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);

  if (!lines.length || !lines[0].trim()) {
    throw new Error("TSP CSV is empty");
  }

  const headers = lines[0].split(",").map(stripCsvQuotes);
  const dateIndex = headers.findIndex((h) => h.toLowerCase() === "date");
  const priceIndex = headers.findIndex(
    (h) => h.toLowerCase() === csvColumn.toLowerCase(),
  );

  if (dateIndex < 0 || priceIndex < 0) {
    throw new Error(
      `TSP CSV missing Date or ${csvColumn} column (found: ${headers.join(", ")})`,
    );
  }

  const byDate = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const fields = line.split(",");
    const date = stripCsvQuotes(fields[dateIndex]);
    const rawPrice = stripCsvQuotes(fields[priceIndex]);
    if (!rawPrice) continue;
    const price = Number(rawPrice);
    if (ISO_DATE.test(date) && Number.isFinite(price) && price > 0) {
      if (startDate && date < startDate) continue;
      byDate.set(date, price);
    }
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, price]) => ({ date, price }));
}
