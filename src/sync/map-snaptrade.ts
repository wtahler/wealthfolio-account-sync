import type { ActivityImport, ActivityType } from "@wealthfolio/addon-sdk";
import type { SnapTradeActivity, SnapTradePosition } from "../snaptrade/types";

/**
 * SnapTrade activity conventions (observed live): BUY has positive units and
 * NEGATIVE amount (cash out); SELL has negative units and positive amount;
 * DIVIDEND/CONTRIBUTION are positive amounts. The stable activity `id` goes
 * into the `[snaptrade:<id>]` comment marker for content-hash dedup, same
 * scheme as the Plaid markers.
 */

/** Money-market sweep funds (SPAXX, FDRXX, VMFXX, SWVXX…): cash churn, not
 *  positions. Trades in them at $1.00 are skipped. */
const SWEEP_PATTERN = /^[A-Z]{2,4}XX$/;
/** FDIC-insured deposit sweeps: Fidelity et al. park uninvested cash in a
 *  partner-bank deposit (pseudo-symbol FDIC#####, description "CORE ACCOUNT
 *  FDIC INSURED DEPOSIT"). Same cash churn as money-market sweeps — the real
 *  CONTRIBUTION/INTEREST/DIVIDEND rows are separate (verified against live
 *  Fidelity data), so the buy/sell into the core account carries no economic
 *  signal and its pseudo-ticker resolves to nothing. */
const FDIC_SWEEP_PATTERN = /^FDIC\d+$/i;
const CORE_ACCOUNT_PATTERN = /core account|fdic insured deposit/i;

/**
 * Map brokerage-specific security identifiers to their
 * corresponding market-data symbols.
 *
 * TODO: Move these mappings into per-account configuration.
 */
const SYMBOL_ALIASES: Record<string, string> = {
  OFW2: "VITSX",
};

function normalizeSymbol(symbol: string): string {
  const cleaned = symbol.trim().toUpperCase();

  return SYMBOL_ALIASES[cleaned] ?? cleaned;
}

/** True when a BUY/SELL/REI/TRANSFER row is just cash sweeping in/out of a
 *  core cash vehicle (not a real position). NOT consulted for cash activity
 *  types (INTEREST/DIVIDEND/CONTRIBUTION/…), whose own branches force an empty
 *  symbol — so a genuine "INTEREST EARNED FDIC…" row still imports as cash. */
function isCashSweep(activity: SnapTradeActivity, symbol: string): boolean {
  if (symbol && FDIC_SWEEP_PATTERN.test(symbol)) return true;
  if (
    symbol &&
    SWEEP_PATTERN.test(symbol) &&
    Math.abs(activity.price ?? 0) === 1
  ) {
    return true;
  }
  return CORE_ACCOUNT_PATTERN.test(activity.description ?? "");
}

export interface SnapTradeMapResult {
  rows: ActivityImport[];
  skipped: { id: string; reason: string }[];
}

function row(
  activity: SnapTradeActivity,
  wfAccountId: string,
  fallbackCurrency: string,
  lineNumber: number,
  activityType: ActivityType,
  symbol: string,
  extra: Partial<ActivityImport>,
  suffix = "",
): ActivityImport {
  const label = (activity.description ?? activity.type).slice(0, 80);

  const transactionId = suffix
    ? `${activity.id}:${suffix}`
    : activity.id;

  return {
    accountId: wfAccountId,
    currency: activity.currency?.code ?? fallbackCurrency,
    activityType,
    date: (activity.trade_date ?? activity.settlement_date ?? "").slice(0, 10),
    symbol,
    fee: activity.fee ?? 0,
    comment: `${label} [snaptrade:${transactionId}]`,
    lineNumber,
    isValid: false,
    isDraft: false,
    ...extra,
  };
}

export function mapSnapTradeActivities(
  activities: SnapTradeActivity[],
  wfAccountId: string,
  fallbackCurrency: string,
  splitRatios: Map<string, number> = new Map(),
): SnapTradeMapResult {
  const rows: ActivityImport[] = [];
  const skipped: { id: string; reason: string }[] = [];

  const sorted = [...activities].sort((a, b) => {
    const da = a.trade_date ?? "";
    const db = b.trade_date ?? "";
    return da < db ? -1 : da > db ? 1 : 0;
  });

  for (const activity of sorted) {
    const symbol = normalizeSymbol(
      activity.symbol?.symbol ?? "",
    );
    const units = activity.units ?? 0;
    const absUnits = Math.abs(units);
    const absAmount = Math.abs(activity.amount ?? 0);
    const price =
      activity.price && activity.price !== 0
        ? Math.abs(activity.price)
        : absUnits > 0
          ? absAmount / absUnits
          : 0;
    const n = rows.length + 1;
    const type = activity.type.toUpperCase();
// Vanguard settlement-fund reinvestment entries without share quantities.
// Do not interpret these as investment purchases.
    if (
      type === "REI" &&
      symbol === "VMFXX" &&
      units === 0 &&
      price === 0
    ) {
      skipped.push({
        id: activity.id,
        reason: `money-market sweep (${symbol}, zero-unit REI)`,
      });
      continue;
    }
    if (
      (type === "BUY" ||
        type === "SELL" ||
        type === "REI" ||
        type === "TRANSFER") &&
      isCashSweep(activity, symbol)
    ) {
      const kind = FDIC_SWEEP_PATTERN.test(symbol)
        ? "FDIC deposit"
        : "money-market";
      skipped.push({
        id: activity.id,
        reason: `${kind} sweep (${symbol || activity.description || "core"})`,
      });
      continue;
    }

    switch (type) {
        case "SPLIT": {
          const splitDate = (
            activity.trade_date ??
            activity.settlement_date ??
            ""
          ).slice(0, 10);
        
          const key = `${symbol}:${splitDate}`;
          const ratio = splitRatios.get(key);
        
          if (
            ratio === undefined ||
            !Number.isFinite(ratio) ||
            ratio <= 0 ||
            ratio === 1
          ) {
            throw new Error(
              `Unresolved stock split: ${symbol} on ${splitDate}`
            );
          }
        
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "SPLIT",
              symbol,
              {
                amount: ratio,
                fee: 0,
              },
            ),
          );
        
          break;
        }
      case "SWEEP IN":
      case "SWEEP OUT":
      case "REALIZEDGAINLOSS":
        skipped.push({
          id: activity.id,
          reason: `internal accounting: ${type}`,
        });
        break;
      case "BUY":
      case "REI": // dividend reinvestment is a buy funded by the dividend row
        if (!symbol || absUnits === 0) {
          skipped.push({
            id: activity.id,
            reason:
              `${type}: symbol=${symbol || "(missing)"}, ` +
              `units=${units}, amount=${activity.amount ?? "null"}, ` +
              `price=${activity.price ?? "null"}`,
          });
          break;
        }
        rows.push(
          row(activity, wfAccountId, fallbackCurrency, n, "BUY", symbol, {
            quantity: absUnits,
            unitPrice: price,
            amount: absAmount,
          }),
        );
        break;
      case "SELL":
        if (!symbol || absUnits === 0) {
          skipped.push({
            id: activity.id,
            reason: "SELL without symbol/units",
          });
          break;
        }
        rows.push(
          row(activity, wfAccountId, fallbackCurrency, n, "SELL", symbol, {
            quantity: absUnits,
            unitPrice: price,
            amount: absAmount,
          }),
        );
        break;
      case "CAPITAL GAIN (LT)":
      case "CAPITAL GAIN (ST)":
      case "CAPITAL_GAINS_LONG":
      case "CAPITAL_GAINS_SHORT":
      case "DIVIDEND":
      case "STOCK_DIVIDEND":
        if (type === "STOCK_DIVIDEND" && symbol && absUnits > 0) {
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "TRANSFER_IN",
              symbol,
              {
                quantity: absUnits,
                unitPrice: price,
                amount: absAmount,
              },
            ),
          );
        } else if (
          type === "DIVIDEND" &&
          symbol &&
          absUnits > 0 &&
          absAmount > 0
        ) {
          // SnapTrade provides reinvested shares and dividend cash.
          // Example: 0.115 shares acquired with a $15.74 dividend.
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "DIVIDEND",
              symbol,
              {
                subtype: "DRIP",
                amount: absAmount,
                quantity: absUnits,
                unitPrice: absAmount / absUnits,
              },
            ),
          );
        } else {
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "DIVIDEND",
              symbol,
              {
                amount: absAmount,
              },
            ),
          );
        }
        break;
      case "CONTRIBUTION":
        rows.push(
          row(activity, wfAccountId, fallbackCurrency, n, "DEPOSIT", "", {
            amount: absAmount,
          }),
        );
        break;
      case "WITHDRAWAL":
        rows.push(
          row(activity, wfAccountId, fallbackCurrency, n, "WITHDRAWAL", "", {
            amount: absAmount,
          }),
        );
        break;
      case "INTEREST":
        rows.push(
          row(activity, wfAccountId, fallbackCurrency, n, "INTEREST", "", {
            amount: absAmount,
          }),
        );
        break;
      case "ADVISOR FEE":
      case "FEE":
        if (symbol && units < 0 && absAmount > 0) {
          // Sell shares to fund the fee.
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "SELL",
              symbol,
              {
                quantity: absUnits,
                unitPrice: absAmount / absUnits,
                amount: absAmount,
                fee: 0,
              },
              "SELL",
            ),
          );
      
          // Record the actual fee expense.
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "FEE",
              "",
              {
                amount: absAmount,
                fee: 0,
              },
              "FEE",
            ),
          );
        } else {
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              "FEE",
              "",
              {
                amount: absAmount,
              },
            ),
          );
        }
        break;
      case "TRANSFER":
      case "ROLLOVER (INCOMING)":
      case "EXTERNAL_ASSET_TRANSFER_IN":
      case "EXTERNAL_ASSET_TRANSFER_OUT": {
        const inbound =
          type === "ROLLOVER (INCOMING)" ||
          type === "EXTERNAL_ASSET_TRANSFER_IN" ||
          (type !== "EXTERNAL_ASSET_TRANSFER_OUT" &&
            (units !== 0 ? units > 0 : (activity.amount ?? 0) > 0));

        // Fidelity contributions are external transfers into the account.
        const isContribution =
          type === "TRANSFER" &&
          inbound &&
          /^contribution\b/i.test(
            (activity.description ?? "").trim(),
          );

        // Explicitly external SnapTrade transfers and incoming rollovers are external.
        const isExternal =
          isContribution ||
          type === "ROLLOVER (INCOMING)" ||
          type === "EXTERNAL_ASSET_TRANSFER_IN" ||
          type === "EXTERNAL_ASSET_TRANSFER_OUT";

        if (symbol && absUnits > 0) {
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              inbound ? "TRANSFER_IN" : "TRANSFER_OUT",
              symbol,
              {
                quantity: absUnits,
                unitPrice: price,
                amount: absAmount,
                ...(isExternal ? { isExternal: true } : {}),
              },
            ),
          );
        } else {
          rows.push(
            row(
              activity,
              wfAccountId,
              fallbackCurrency,
              n,
              inbound ? "TRANSFER_IN" : "TRANSFER_OUT",
              "",
              {
                amount: absAmount,
                ...(isExternal ? { isExternal: true } : {}),
              },
            ),
          );
        }

        break;
      }
      default:
        skipped.push({
          id: activity.id,
          reason: `unsupported type ${activity.type}`,
        });
    }
  }

  return { rows, skipped };
}

/**
 * Positions predating the broker's transaction history come in as baseline
 * TRANSFER_INs (dated before the earliest activity), cash-equivalent
 * positions as one cash DEPOSIT anchor — mirrors the Plaid investment
 * baseline logic with `[snaptrade:baseline:…]` markers.
 */
/**
 * Build opening positions that reconcile current SnapTrade holdings
 * with imported transaction history.
 *
 * Supports stock splits by treating the transaction history as:
 *
 *   currentUnits = openingUnits * multiplier + netActivity
 *
 * Opening units are calculated by solving that equation.
 */
export function buildSnapTradeBaseline(
  positions: SnapTradePosition[],
  rows: ActivityImport[],
  snapAccountId: string,
  wfAccountId: string,
  fallbackCurrency: string,
  earliestDate: string | null,
): ActivityImport[] {
  const anchorDate = earliestDate
    ? new Date(
        new Date(`${earliestDate}T00:00:00Z`).getTime() -
          86400_000,
      )
        .toISOString()
        .slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  interface PositionCalculation {
    multiplier: number;
    netActivity: number;
  }

  const calculations = new Map<string, PositionCalculation>();

  // Process activities in chronological order.
  const sortedRows = [...rows].sort((a, b) =>
    String(a.date ?? "").localeCompare(String(b.date ?? "")),
  );

  for (const activity of sortedRows) {
    const symbol = normalizeSymbol(
      activity.symbol ?? "",
    );

    if (!symbol) continue;

    const calculation = calculations.get(symbol) ?? {
      multiplier: 1,
      netActivity: 0,
    };

    const quantity = Number(activity.quantity ?? 0);

    switch (activity.activityType) {
      case "BUY":
      case "TRANSFER_IN":
        calculation.netActivity += quantity;
        break;
      
      case "DIVIDEND":
        if (activity.subtype === "DRIP") {
          calculation.netActivity += quantity;
        }
        break;

      case "SELL":
      case "TRANSFER_OUT":
        calculation.netActivity -= quantity;
        break;

      case "SPLIT": {
        const ratio = Number(activity.amount ?? 0);

        if (!Number.isFinite(ratio) || ratio <= 0) {
          throw new Error(
            `Invalid split ratio for ${symbol}: ${ratio}`,
          );
        }

        calculation.multiplier *= ratio;
        calculation.netActivity *= ratio;

        break;
      }
    }

    calculations.set(symbol, calculation);
  }

  const baseline: ActivityImport[] = [];

  let cashAnchor = 0;

  for (const position of positions) {
    const symbol = normalizeSymbol(
      position.symbol?.symbol?.symbol ?? "",
    );

    const currentUnits = position.units ?? 0;

    if (currentUnits <= 0) continue;

    // Preserve existing cash-equivalent handling.
    if (
      position.cash_equivalent ||
      (symbol &&
        (SWEEP_PATTERN.test(symbol) ||
          FDIC_SWEEP_PATTERN.test(symbol)))
    ) {
      cashAnchor += currentUnits * (position.price ?? 1);
      continue;
    }

    if (!symbol) continue;

    const calculation = calculations.get(symbol) ?? {
      multiplier: 1,
      netActivity: 0,
    };

    if (
      !Number.isFinite(calculation.multiplier) ||
      calculation.multiplier <= 0 ||
      !Number.isFinite(calculation.netActivity)
    ) {
      throw new Error(
        `Invalid baseline calculation for ${symbol}`,
      );
    }

    // Solve:
    // current = opening * multiplier + netActivity
    const openingUnits =
      (currentUnits - calculation.netActivity) /
      calculation.multiplier;

    if (!Number.isFinite(openingUnits)) {
      throw new Error(
        `Non-finite opening quantity for ${symbol}`,
      );
    }

    // Allow small floating-point differences.
    const tolerance = Math.max(
      1e-6,
      Math.abs(currentUnits) * 1e-8,
    );

    if (openingUnits < -tolerance) {
      throw new Error(
        `Cannot reconcile ${symbol}: calculated opening ` +
        `quantity ${openingUnits} is negative. ` +
        `Current holdings: ${currentUnits}`,
      );
    }

    if (openingUnits <= tolerance) continue;

    baseline.push({
      accountId: wfAccountId,
      currency:
        position.currency?.code ?? fallbackCurrency,
      activityType: "TRANSFER_IN",
      date: anchorDate,
      symbol,
      quantity: openingUnits,
      unitPrice:
        position.average_purchase_price ??
        position.price ??
        0,
      fee: 0,
      comment:
        `Baseline position ` +
        `[snaptrade:baseline:${snapAccountId}:${symbol}]`,
      lineNumber: 0,
      isExternal: true,
      isValid: false,
      isDraft: false,
    });
  }

  // Preserve existing cash baseline behavior.
  if (cashAnchor > 0.01) {
    baseline.push({
      accountId: wfAccountId,
      currency: fallbackCurrency,
      activityType: "DEPOSIT",
      date: anchorDate,
      symbol: "",
      amount: Math.round(cashAnchor * 100) / 100,
      fee: 0,
      comment:
        `Baseline cash ` +
        `[snaptrade:baseline:${snapAccountId}:cash]`,
      lineNumber: 0,
      isValid: false,
      isDraft: false,
    });
  }

  return baseline;
}
