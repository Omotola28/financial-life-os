import type { TxnKind } from "@/lib/classify/classify";

export type EffectiveTxn = {
  id: string;
  postedOn: string;
  amountMinor: number;
  currency: string;
  kind: TxnKind;
  categoryGroup: string | null;
  companyPersonalClass: string | null;
};

export type CashFlow = {
  currency: string;
  /** Salary, consulting, other income, interest received, dividends, company salary/dividends paid to me. */
  income: number;
  /** Spending + fees + interest charged, net of refunds. Positive number = money spent. */
  spending: number;
  essentials: number;
  discretionary: number;
  uncategorisedSpending: number;
  /** Money moved into investments (ISA etc). Not spending. */
  invested: number;
  /** Company → me reimbursements of expenses I paid. Not income. */
  reimbursed: number;
  /** Director's loan movements (positive = company lent me money). Not income. */
  directorsLoanNet: number;
  /** income − spending. Excludes transfers, investments, reimbursements and director's loan. */
  net: number;
  /** Items excluded because they need a decision from me. */
  needsClassification: number;
  excludedTransfers: number;
};

/**
 * Personal monthly cash flow. Card purchases count as spending when they happen;
 * card repayments are transfers, so the same money is never counted twice.
 * Input must be personal-entity transactions in ONE currency (caller groups by currency).
 */
export function cashFlow(txns: EffectiveTxn[], currency: string): CashFlow {
  const cf: CashFlow = {
    currency,
    income: 0,
    spending: 0,
    essentials: 0,
    discretionary: 0,
    uncategorisedSpending: 0,
    invested: 0,
    reimbursed: 0,
    directorsLoanNet: 0,
    net: 0,
    needsClassification: 0,
    excludedTransfers: 0,
  };
  for (const t of txns) {
    if (t.currency !== currency) throw new Error("cashFlow received a mixed-currency list");
    const a = t.amountMinor;
    switch (t.kind) {
      case "income":
      case "dividend":
        cf.income += a;
        break;
      case "interest":
      case "fee":
        if (a > 0) cf.income += a;
        else addSpend(cf, -a, "debt");
        break;
      case "spending":
        addSpend(cf, -a, t.categoryGroup);
        break;
      case "refund":
        // A refund reduces spending (in the same group when known).
        addSpend(cf, -a, t.categoryGroup);
        break;
      case "investment_contribution":
        cf.invested += -a;
        break;
      case "transfer":
        cf.excludedTransfers += 1;
        break;
      case "company_personal":
        switch (t.companyPersonalClass) {
          case "salary":
          case "dividend":
            cf.income += a;
            break;
          case "expense_reimbursement":
            cf.reimbursed += a;
            break;
          case "directors_loan_to_me":
          case "directors_loan_repaid_by_me":
            cf.directorsLoanNet += a;
            break;
          default:
            cf.needsClassification += 1;
        }
        break;
      case "unknown":
        cf.needsClassification += 1;
        break;
    }
  }
  cf.net = cf.income - cf.spending;
  return cf;
}

function addSpend(cf: CashFlow, amount: number, group: string | null) {
  cf.spending += amount;
  if (group === "essential" || group === "debt") cf.essentials += amount;
  else if (group === "discretionary") cf.discretionary += amount;
  else cf.uncategorisedSpending += amount;
}
