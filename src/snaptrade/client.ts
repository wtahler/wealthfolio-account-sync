import type { AddonContext } from "@wealthfolio/addon-sdk";
import type { SnapTradeAccount, SnapTradeActivity, SnapTradeAuthorization, SnapTradeLoginResponse, SnapTradePosition, SnapTradeSymbol } from "./types";

export const SNAPTRADE_CLIENT_ID_KEY = "snaptrade-client-id";
export const SNAPTRADE_CONSUMER_KEY_KEY = "snaptrade-consumer-key";
const BASE_URL = "https://api.snaptrade.com";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
const text = (v: unknown): string | null => typeof v === "string" && v.trim() ? v : null;
const decimal = (v: unknown, field: string, required = false): number | null => {
  if (v == null) { if (required) throw new Error(`SnapTrade missing ${field}`); return null; }
  if (typeof v !== "string" && typeof v !== "number") throw new Error(`SnapTrade invalid ${field}`);
  if (typeof v === "string" && !v.trim()) throw new Error(`SnapTrade empty ${field}`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`SnapTrade invalid ${field}: ${String(v)}`);
  return n;
};
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Obj).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
function symbolFrom(instrument: unknown): SnapTradeSymbol | null {
  const i = obj(instrument);
  const symbol = text(i.symbol) ?? text(i.raw_symbol);
  if (!symbol) return null;
  return { symbol, raw_symbol: text(i.raw_symbol), description: text(i.description), currency: { code: text(i.currency) }, type: { code: text(i.kind) } };
}
function normalizeAccount(raw: unknown): SnapTradeAccount {
  const a = obj(raw);
  const id = text(a.id);
  if (!id) throw new Error("SnapTrade account missing id");
  const name = text(a.display_name) ?? text(a.name) ?? text(a.masked_account_number) ?? id;
  const connection = text(a.connection_id) ?? text(a.brokerage_authorization);
  if (!connection) throw new Error(`SnapTrade account ${id} missing connection_id`);
  const netValue = obj(a.net_value);
  const netAmount = decimal(
    netValue.amount,
    `account ${id} net_value.amount`,
  );
  const legacyBalance = obj(a.balance);
  const legacyTotal = obj(legacyBalance.total);
  const totalCurrency =
    text(netValue.currency) ??
    text(obj(a.currency).code) ??
    text(a.currency) ??
    text(legacyTotal.currency) ??
    "USD";
  const sync = obj(a.sync_status);
  const transactions = obj(sync.transactions);
  const institution = obj(a.institution);
  return {
    id, brokerage_authorization: connection, name,
    number: text(a.masked_account_number) ?? text(a.number),
    institution_name: text(a.institution_name) ?? text(institution.name),
    raw_type: text(a.raw_type) ?? text(a.kind),
    status: text(a.status),
    balance: { total: { amount: netAmount ?? decimal(legacyTotal.amount, `account ${id} balance`), currency: totalCurrency } },
    sync_status: { transactions: {
      first_transaction_date: text(transactions.first_transaction_date),
      last_successful_sync: text(transactions.last_successful_sync),
    } },
    meta: obj(a.meta),
  };
}
function normalizeTransaction(raw: unknown): SnapTradeActivity {
  const a = obj(raw);
  const id = text(a.transaction_id) ?? text(a.id);
  // Never invent IDs: deduplication depends on them.
  if (!id) throw new Error("SnapTrade transaction has no stable transaction_id; import blocked to avoid duplicates");
  const type = text(a.type);
  const date = text(a.date) ?? text(a.trade_date);
  if (!type || !date) throw new Error(`SnapTrade transaction ${id} missing type/date`);
  const currency = text(obj(a.priced_in).code) ?? text(obj(a.currency).code) ?? text(a.currency);
  const amount = decimal(a.amount, `transaction ${id} amount`, true);
  const units = decimal(a.units, `transaction ${id} units`, true);
  const fee = decimal(a.fee, `transaction ${id} fee`, true);
  return {
    id, type, trade_date: date, settlement_date: text(a.settlement_date),
    symbol: symbolFrom(a.instrument) ?? (Object.keys(obj(a.symbol)).length ? a.symbol as SnapTradeSymbol : null),
    units, price: decimal(a.price, `transaction ${id} price`), amount, fee,
    currency: { code: currency }, description: text(a.description),
  };
}
function normalizePosition(raw: unknown): SnapTradePosition {
  const p = obj(raw);
  const sym = symbolFrom(p.instrument);
  const units = decimal(p.units, "position units", true);
  const price = decimal(p.price, "position price");
  const cost = decimal(p.cost_basis, "position cost_basis");
  if (units !== 0 && !sym && p.cash_equivalent !== true) throw new Error("SnapTrade position has no recognizable symbol; baseline blocked");
  return {
    symbol: sym ? { symbol: sym } : null,
    units, price, average_purchase_price: cost,
    cash_equivalent: p.cash_equivalent === true,
    currency: { code: text(p.currency) ?? text(obj(p.currency).code) ?? text(obj(p.instrument).currency) },
  };
}

export class SnapTradeClient {
  constructor(private readonly ctx: AddonContext) {}
  async isConfigured(): Promise<boolean> {
    const [id, key] = await Promise.all([this.ctx.api.secrets.get(SNAPTRADE_CLIENT_ID_KEY), this.ctx.api.secrets.get(SNAPTRADE_CONSUMER_KEY_KEY)]);
    return Boolean(id && key);
  }
  async saveCredentials(clientId: string, consumerKey: string): Promise<void> {
    await this.ctx.api.secrets.set(SNAPTRADE_CLIENT_ID_KEY, clientId.trim());
    await this.ctx.api.secrets.set(SNAPTRADE_CONSUMER_KEY_KEY, consumerKey.trim());
  }
  private async sign(payload: string, key: string): Promise<string> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("WebCrypto unavailable; cannot sign SnapTrade requests");
    const enc = new TextEncoder();
    const cryptoKey = await subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await subtle.sign("HMAC", cryptoKey, enc.encode(payload));
    return btoa(String.fromCharCode(...new Uint8Array(signature)));
  }
  private async request<T>(method: "GET" | "POST" | "DELETE", path: string, query: Record<string, string> = {}, body: unknown = null): Promise<T> {
    const [clientId, consumerKey] = await Promise.all([this.ctx.api.secrets.get(SNAPTRADE_CLIENT_ID_KEY), this.ctx.api.secrets.get(SNAPTRADE_CONSUMER_KEY_KEY)]);
    if (!clientId || !consumerKey) throw new Error("SnapTrade credentials are not configured");
    for (let attempt = 1; ; attempt++) {
      const qs = new URLSearchParams({ ...query, clientId, timestamp: String(Math.floor(Date.now() / 1000)) }).toString();
      const signature = await this.sign(canonicalJson({ content: body, path, query: qs }), consumerKey);
      try {
        const res = await this.ctx.api.network.request({
          url: `${BASE_URL}${path}?${qs}`, method,
          headers: { Signature: signature, ...(body !== null ? { "Content-Type": "application/json" } : {}) },
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        });
        if (res.status < 200 || res.status >= 300) {
          let detail = "";
          try { detail = String(obj(JSON.parse(res.body)).detail ?? ""); } catch { /* non-JSON error */ }
          throw new Error(`SnapTrade HTTP ${res.status} (${method} ${path})${detail ? `: ${detail}` : ""}`);
        }
        if (!res.body?.trim()) return undefined as T;
        return JSON.parse(res.body) as T;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= 4 || !/error sending request|timed out|timeout|network/i.test(message)) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt * 1500));
      }
    }
  }
  async listAccounts(): Promise<SnapTradeAccount[]> {
    const result = await this.request<{ results: unknown[] }>("GET", "/accounts/all");
    if (!Array.isArray(result?.results)) throw new Error("SnapTrade accounts response missing results array");
    return result.results.filter(a => obj(a).kind === "investment").map(normalizeAccount);
  }
  async listAuthorizations(): Promise<SnapTradeAuthorization[]> {
    const result = await this.request<unknown>("GET", "/authorizations");
    if (!Array.isArray(result)) throw new Error("SnapTrade authorizations response was not an array");
    return result as SnapTradeAuthorization[];
  }
  async removeAuthorization(authorizationId: string): Promise<void> {
    // This permanently deletes a brokerage connection in SnapTrade.
    await this.request<unknown>("DELETE", `/connection/${encodeURIComponent(authorizationId)}`);
  }
  async createPortalUrl(): Promise<SnapTradeLoginResponse> {
    return this.request<SnapTradeLoginResponse>("POST", "/snapTrade/login");
  }
  async accountActivities(accountId: string, startDate: string, endDate: string): Promise<SnapTradeActivity[]> {
    const all: SnapTradeActivity[] = [];
    const limit = 1000;
    for (let offset = 0; ; offset += limit) {
      const page = await this.request<{ data: unknown[]; pagination: { total: number } }>("GET", `/accounts/${encodeURIComponent(accountId)}/transactions`, { startDate, endDate, offset: String(offset), limit: String(limit) });
      if (!Array.isArray(page?.data) || !Number.isSafeInteger(page?.pagination?.total) || page.pagination.total < 0) throw new Error("Invalid SnapTrade transaction pagination response");
      all.push(...page.data.map(normalizeTransaction));
      if (offset + page.data.length >= page.pagination.total) break;
      if (page.data.length === 0) throw new Error("SnapTrade returned empty transaction page before pagination completed");
    }
    return all;
  }
  async accountPositions(accountId: string): Promise<SnapTradePosition[]> {
    const result = await this.request<{ results: unknown[] }>("GET", `/accounts/${encodeURIComponent(accountId)}/positions/all`);
    if (!Array.isArray(result?.results)) throw new Error("SnapTrade positions response missing results array");
    return result.results.map(normalizePosition);
  }
}
