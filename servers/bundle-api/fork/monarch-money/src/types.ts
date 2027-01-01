/**
 * Type definitions for the Monarch Money MCP server.
 *
 * Shapes here represent the slice of Monarch's GraphQL data model the server
 * exposes to MCP tools. They are intentionally permissive: GraphQL responses
 * may contain extra fields we don't model, and Monarch occasionally adds new
 * ones, so unknown trailing properties are tolerated.
 */

import type { AccountTypeName } from './monarch-client/account-types.js';

export interface Account {
  id: string;
  displayName: string;
  syncDisabled?: boolean;
  isHidden?: boolean;
  isAsset?: boolean;
  type?: { name: string; display: string } | null;
  subtype?: { name: string; display: string } | null;
  currentBalance?: number | null;
  displayBalance?: number | null;
  includeInNetWorth?: boolean;
  institution?: { id: string; name: string } | null;
  updatedAt?: string;
  createdAt?: string;
}

export interface BalanceSnapshot {
  date: string;
  balance: number;
}

export interface CreateManualAccountInput {
  name: string;
  type: AccountTypeName;
  subtype: string;
  /** Signed, like every balance this server takes: negative for a liability. */
  balance: number;
  includeInNetWorth: boolean;
}

/** A manual account that EXISTS. Every other outcome of a create is thrown. */
export interface CreateManualAccountResult {
  created: true;
  accountId: string;
  name: string;
  type: string;
  subtype: string;
  isAsset: boolean;
  /** The opening balance asked for, signed. */
  balance: number;
  /**
   * The signed balance Monarch reports for the account after the create, or
   * null when it could not be read back.
   */
  recordedBalance: number | null;
  includeInNetWorth: boolean;
  /** Present when the account exists but something about it needs attention. */
  warnings?: string[];
}

/**
 * Result of writing balance snapshots via Monarch's balance-history importer.
 *
 * `status` is the terminal status reported by the upload session poll
 * (`completed` on success). `updatedCount` is the number of dated snapshots the
 * caller asked to set; `startDate`/`endDate` bound them for confirmation.
 */
export interface SetBalanceHistoryResult {
  accountId: string;
  updatedCount: number;
  startDate: string;
  endDate: string;
  status: string;
}

/**
 * The security a holding is a position in.
 *
 * Monarch models holdings as per-account legs of a portfolio-wide aggregate
 * keyed by security, so every holding has one of these. It is carried alongside
 * the holding's own fields rather than folded into them because the two names
 * disagree: `Holding.name` is whatever the institution calls the position and
 * varies between accounts holding the same fund, while `Security.name` is
 * Monarch's canonical name for it. `Security.id` is the join key that says two
 * positions in different accounts are the same security.
 *
 * `ticker` and `currentPrice` are null for institution-only funds that have no
 * public symbol (e.g. a 401(k)'s "Instl 500 Index Trust").
 */
export interface Security {
  id: string;
  ticker?: string | null;
  name?: string | null;
  type?: string | null;
  typeDisplay?: string | null;
  currentPrice?: number | null;
}

/**
 * One position in one account.
 *
 * `costBasis` is null wherever the institution does not report one (common on
 * money-market positions), and `ticker` is null for funds with no public
 * symbol — in both cases the field is genuinely absent upstream, not dropped
 * here. `type`/`typeDisplay` is the asset class, and is the only field that
 * distinguishes a money-market fund (`cash`) from equity.
 */
export interface Holding {
  id: string;
  ticker?: string | null;
  name?: string | null;
  quantity?: number;
  costBasis?: number | null;
  value?: number | null;
  type?: string | null;
  typeDisplay?: string | null;
  closingPrice?: number | null;
  security?: Security | null;
}

export interface NetWorthSnapshot {
  date: string;
  netWorth: number;
  assets?: number | null;
  liabilities?: number | null;
}

export interface NetWorthByTypeRow {
  type: string;
  balance: number;
}

export interface CashflowSummary {
  startDate: string;
  endDate: string;
  // Income is positive; expense is negative (Monarch's sign convention).
  income: number;
  expense: number;
  savings: number;
  // Fraction in [0, 1]; Monarch returns 0 when income is 0.
  savingsRate?: number;
}

export interface TransactionsSummary {
  count: number;
  totalIncome: number;
  totalExpense: number;
  averageTransaction: number;
}

export interface Category {
  id: string;
  name: string;
  icon?: string | null;
  isSystemCategory?: boolean;
  group?: { id: string; name: string; type?: string } | null;
}

export interface CategoryGroup {
  id: string;
  name: string;
  type?: string;
}

export interface Tag {
  id: string;
  name: string;
  color?: string | null;
  order?: number | null;
}

export interface Merchant {
  id: string;
  name: string;
}

export interface TransactionSplit {
  id: string;
  amount: number;
  notes?: string | null;
  category?: { id: string; name: string } | null;
  merchant?: { id: string; name: string } | null;
}

export interface Transaction {
  id: string;
  amount: number;
  pending?: boolean;
  date: string;
  notes?: string | null;
  hideFromReports?: boolean;
  needsReview?: boolean;
  reviewedAt?: string | null;
  isSplitTransaction?: boolean;
  account?: { id: string; displayName: string } | null;
  category?: { id: string; name: string } | null;
  merchant?: { id: string; name: string } | null;
  tags?: Tag[];
  splits?: TransactionSplit[];
}

export interface TransactionFilter {
  accountIds?: string[];
  categoryIds?: string[];
  tagIds?: string[];
  merchantIds?: string[];
  startDate?: string;
  endDate?: string;
  search?: string;
  amountGte?: number;
  amountLte?: number;
  needsReview?: boolean;
  hideFromReports?: boolean;
  isSplit?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * Forecast occurrence of a recurring transaction stream.
 *
 * Monarch's `recurringTransactionItems` returns flat per-occurrence rows whose
 * stream metadata only exposes id/name/frequency/isActive — the underlying
 * stream object does NOT carry merchant, category, or account fields, so we
 * cannot surface them here without a separate per-stream lookup.
 */
export interface RecurringTransaction {
  id: string;
  name: string;
  amount: number;
  date: string;
  frequency?: string | null;
  isActive?: boolean;
}

export interface SpendingByCategory {
  categoryId: string;
  categoryName: string;
  amount: number;
}

/**
 * View of a transaction rule.
 *
 * Monarch's modern schema removes the older flat fields (`setMerchantId`,
 * `setCategoryId`, `setHideFromReports`, `setNeedsReview`, `setTagIds`,
 * `categoryCriteria`) and replaces `merchantCriteria` with an array of
 * structured matchers.
 */
export interface TransactionRule {
  id: string;
  order?: number;
  merchantCriteriaUseOriginalStatement?: boolean;
  merchantCriteria?: Array<{ operator: string; value: string }> | null;
  amountCriteria?: {
    operator: string;
    value: number;
    isExpense: boolean;
  } | null;
  categoryIds?: string[] | null;
  accountIds?: string[] | null;
  // Action fields. These mirror the write surface so a rule can be read back
  // and re-supplied on edit (`update_transaction_rule` is a full replace).
  // On read, the "set category" action resolves to the category object and the
  // "add tags" action to the tag objects — on write the same fields take a
  // bare category-id string and an array of tag-id strings respectively.
  setCategoryAction?: { id: string; name: string } | null;
  setHideFromReportsAction?: boolean;
  addTagsAction?: Array<{ id: string; name: string }> | null;
  lastAppliedAt?: string | null;
}

/**
 * Input for creating or updating a transaction rule.
 *
 * Monarch's `CreateTransactionRuleInput` and `UpdateTransactionRuleInput` share
 * the same field surface; update additionally requires an `id` (see
 * `TransactionRuleInput & { id: string }` at the call sites). Fields that are
 * left `undefined` are omitted from the GraphQL input entirely.
 *
 * Criteria (what the rule matches on) and actions (what the rule does) use
 * different field names — notably `setCategoryAction` takes a bare category-id
 * string, unlike the `categoryIds` *criteria* array.
 */
export interface TransactionRuleInput {
  // Criteria — what the rule matches.
  merchantCriteria?: Array<{ operator: string; value: string }>;
  merchantCriteriaUseOriginalStatement?: boolean;
  amountCriteria?: {
    operator: string;
    value?: number;
    isExpense?: boolean;
  };
  categoryIds?: string[];
  accountIds?: string[];
  // Actions — what the rule applies to matching transactions.
  setCategoryAction?: string;
  setHideFromReportsAction?: boolean;
  addTagsAction?: string[];
  // Control flag — retroactively apply the rule to existing transactions.
  applyToExistingTransactions?: boolean;
}

/**
 * Per-category budget snapshot for a single month.
 *
 * Synthesized from Monarch's `budgetData.monthlyAmountsByCategory` shape —
 * each row pairs a category with the month's planned amount. The legacy
 * `id`/`endDate`/`rolloverEnabled` fields aren't reachable in the modern
 * schema, so they're not part of this shape.
 */
export interface Budget {
  categoryId: string;
  categoryName?: string;
  amount: number;
  month?: string;
}

export interface SplitInput {
  amount: number;
  categoryId?: string;
  notes?: string;
  merchantId?: string;
}

export interface SessionState {
  /** A bearer token. Empty when the session is a cookie (`cookie`) or holds only a device id. */
  token: string;
  /** A session cookie a headless login was answered with, when it set one. */
  cookie?: string;
  /** `login` when a headless login minted this session, rather than a pasted token. */
  via?: 'login' | 'token';
  obtainedAt: string;
  email?: string;
  /**
   * Stable per-install identifier sent to Monarch as the `device-uuid` header.
   * Persisted across runs so a once-paired install (via email OTP) keeps its
   * trusted-device status — subsequent password logins skip the OTP challenge.
   */
  deviceUuid?: string;
}
