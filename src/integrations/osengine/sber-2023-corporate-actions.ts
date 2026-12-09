// SPDX-License-Identifier: Apache-2.0

/**
 * Retrospective evidence for a single known TQBR corporate event.
 * The issuer's published amount is gross. A statutory deadline is NOT a receipt
 * time; historical or account-specific withholding and settlement remain unknown.
 * Never use this record as complete corporate-action certification or a signal.
 */
export const sber2023Dividend = {
  schema_version: 1,
  type: "cash_dividend",
  id: "RU0009029540:DVCA:788931",
  ticker: "SBER",
  board: "TQBR",
  isin: "RU0009029540",
  fiscal_year: 2022,
  approval_date: "2023-04-21",
  // Disclosure page records 15:45 Moscow with minute precision, not seconds.
  public_disclosure_minute_moscow: "2023-04-21T15:45+03:00",
  record_date: "2023-05-11",
  last_eligible_purchase_date: "2023-05-08",
  ex_date: "2023-05-10",
  settlement_cycle_at_entitlement: "T+2",
  settlement_cycle_changed_to_t_plus_one_date: "2023-07-31",
  amount: 25,
  amount_basis: "GROSS_PER_SHARE",
  currency: "RUB",
  payment_deadline_nominees: "2023-05-25",
  payment_deadline_other_registered_holders: "2023-06-16",
  payment_at: null,
  net_per_share: null,
  non_dividend_coverage: "UNKNOWN",
  nsd_foreign_disclosure_request_date: "2023-05-25",
  sources: [
    "https://www.e-disclosure.ru/portal/event.aspx?eventid=8TkQwYycGUOUQtV45Au0MA-B-B",
    "https://www.sberbank.com/investor-relations/dividends",
    "https://www.moex.com/n55276?nt=113",
    "https://fs.moex.com/f/18163/2023-torgovyy-kalendar-akcii-obligacii-2404.pdf#page=1",
    "https://www.moex.com/n62684?nt=111",
    "https://www.nsd.ru/upload/docs/div_IND.pdf#page=2",
  ],
} as const;

type SessionPosition = {
  session_date: string;
  /** Position after all executed trades labeled on the completed session. */
  shares: number;
};
type Basis = "RAW_UNADJUSTED" | "ADJUSTED" | "UNKNOWN";
type Scope = { ticker: string; board: string; from: string; to: string };
const isDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;

/**
 * A diagnostic only, not a change to equity, actual payments or final benchmark.
 * Requires an explicit complete cum-session snapshot from the historical share
 * ledger. Ex-day purchases must not generate an entitlement. A raw price basis
 * is mandatory so a split/dividend-adjusted series cannot count the event twice.
 */
export function estimateSber2023GrossEntitlement(
  scope: Scope,
  basis: Basis,
  completedPositions: readonly SessionPosition[],
) {
  const event = sber2023Dividend;
  const unavailable = (reason: string) => ({
    status: "NOT_APPLICABLE" as const,
    reason,
    eligible_shares: null,
    gross_entitlement_rub: null,
    actual_cash_rub: null,
    net_entitlement_rub: null,
    permits_admission: false,
  });
  if (basis !== "RAW_UNADJUSTED") return unavailable("Requires raw unadjusted RUB share prices");
  if (
    scope.ticker !== event.ticker ||
    scope.board !== event.board ||
    !isDate(scope.from) ||
    !isDate(scope.to) ||
    scope.from > event.last_eligible_purchase_date ||
    scope.to < event.ex_date ||
    scope.from < "2023-01-09" ||
    scope.to > "2023-12-29"
  )
    return unavailable("Known event or cum/ex sessions are outside the scoped completed history");
  const positions = completedPositions.filter(
    (row) => row.session_date === event.last_eligible_purchase_date,
  );
  const shares = positions[0]?.shares;
  if (positions.length !== 1 || shares === undefined || !Number.isSafeInteger(shares) || shares < 0)
    return unavailable("A unique complete long/cash cum-session share balance is required");
  const gross = shares * event.amount;
  if (!Number.isSafeInteger(gross)) return unavailable("Gross entitlement cannot be represented safely");
  return {
    status: "GROSS_DIAGNOSTIC" as const,
    reason: "Known entitlement only; no verified cash receipt, withholding, or all-event coverage",
    eligible_shares: shares,
    gross_entitlement_rub: gross,
    actual_cash_rub: shares === 0 ? 0 : null,
    net_entitlement_rub: shares === 0 ? 0 : null,
    permits_admission: false,
  };
}
