import type { AddonContext } from "@wealthfolio/addon-sdk";

/** Alpha Vantage SPLITS endpoint response. */
interface SplitEvent {
  effective_date: string;
  split_factor: string | number;
}

interface SplitsResponse {
  symbol?: string;
  data?: SplitEvent[];
  Note?: string;
  Information?: string;
  "Error Message"?: string;
}

/** Cache successful responses for this addon runtime, not across restarts. */
const splitCache = new Map<string, Promise<SplitEvent[]>>();

function validateSymbol(symbol: string): string {
  const normalized = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.\-]{1,30}$/.test(normalized)) {
    throw new Error(`Invalid split symbol: ${symbol}`);
  }
  return normalized;
}

async function fetchSplits(
  ctx: AddonContext,
  symbol: string,
): Promise<SplitEvent[]> {
  const apiKey = (await ctx.api.secrets.get("alphavantage-api-key"))?.trim();
  if (!apiKey) {
    throw new Error("Alpha Vantage API key not configured in Account Sync settings");
  }

  const url =
    "https://www.alphavantage.co/query?function=SPLITS" +
    `&symbol=${encodeURIComponent(symbol)}` +
    `&apikey=${encodeURIComponent(apiKey)}`;

  // Network requests must use the addon broker, not browser fetch().
  const response = await ctx.api.network.request({
    url,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (response.status !== 200) {
    throw new Error(`Alpha Vantage split lookup failed: HTTP ${response.status}`);
  }

  let payload: SplitsResponse;
  try {
    payload = JSON.parse(response.body) as SplitsResponse;
  } catch {
    throw new Error("Alpha Vantage returned invalid JSON for split lookup");
  }
  if (payload.Note || payload.Information || payload["Error Message"]) {
    throw new Error(
      `Alpha Vantage split lookup unavailable: ${payload.Note ?? payload.Information ?? payload["Error Message"]}`,
    );
  }
  if (payload.symbol?.toUpperCase() !== symbol || !Array.isArray(payload.data)) {
    throw new Error(`Unexpected Alpha Vantage split response for ${symbol}`);
  }
  return payload.data;
}

/**
 * Resolve a split multiplier from Alpha Vantage by exact ticker and effective date.
 * Throws on missing, ambiguous or invalid data so the caller can block the
 * affected account without advancing its synchronization checkpoint.
 */
export async function lookupSplitRatio(
  ctx: AddonContext,
  symbolInput: string,
  effectiveDate: string,
): Promise<number> {
  const symbol = validateSymbol(symbolInput);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    throw new Error(`Invalid split date: ${effectiveDate}`);
  }

  let pending = splitCache.get(symbol);
  if (!pending) {
    pending = fetchSplits(ctx, symbol);
    splitCache.set(symbol, pending);
  }

  let events: SplitEvent[];
  try {
    events = await pending;
  } catch (error) {
    // A transient API failure should be retried on the next sync.
    splitCache.delete(symbol);
    throw error;
  }

  const matches = events.filter((event) => event.effective_date === effectiveDate);
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one split for ${symbol} on ${effectiveDate}; found ${matches.length}`,
    );
  }

  const ratio = Number(matches[0].split_factor);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio === 1) {
    throw new Error(`Invalid split factor for ${symbol} on ${effectiveDate}: ${matches[0].split_factor}`);
  }
  return ratio;
}
