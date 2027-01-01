/**
 * The account types and subtypes Monarch accepts for a manual account, and
 * which side of the balance sheet each type is on.
 *
 * Source: Monarch's own `accountTypeOptions` response, as captured on
 * 2025-06-02 by Fazekas-Solutions/YnabToMonarch
 * (`public/static-data/monarchAccountTypes.json`), which creates accounts with
 * the same mutation this fork uses. It is a snapshot: a subtype Monarch has
 * added since is refused here until it is added to this table.
 */
export const ACCOUNT_TYPES = {
  depository: {
    isAsset: true,
    subtypes: ['cd', 'checking', 'savings', 'money_market', 'paypal', 'prepaid', 'cash_management'],
  },
  brokerage: {
    isAsset: true,
    subtypes: [
      'brokerage', 'cash_isa', 'cryptocurrency', 'education_savings_account', 'fhsa',
      'fixed_annuity', 'gic', 'health_reimbursement_arrangement', 'health_savings_account', 'ira',
      'isa', 'iso', 'keogh_plan', 'lif', 'lira', 'lrif', 'lrsp', 'mutual_fund',
      'non_taxable_brokerage_account', 'nso', 'other', 'pension', 'prif', 'profit_sharing_plan',
      'qualifying_share_account', 'rdsp', 'resp', 'retirement', 'rlif', 'roth', 'roth_401k', 'rrif',
      'rrsp', 'sarsep_pension', 'sep_ira', 'simple_ira', 'sipp', 'st_401a', 'st_401k', 'st_403b',
      'st_457b', 'st_529', 'stock_plan', 'tfsa', 'thrift_savings_plan', 'trust', 'ugma', 'utma',
      'variable_annuity',
    ],
  },
  real_estate: { isAsset: true, subtypes: ['primary_home', 'secondary_home', 'rental_property'] },
  vehicle: {
    isAsset: true,
    subtypes: ['car', 'boat', 'motorcycle', 'snowmobile', 'bicycle', 'other'],
  },
  valuables: {
    isAsset: true,
    subtypes: ['art', 'jewelry', 'collectibles', 'furniture', 'other'],
  },
  other_asset: { isAsset: true, subtypes: ['other'] },
  credit: { isAsset: false, subtypes: ['credit_card'] },
  loan: {
    isAsset: false,
    subtypes: [
      'auto', 'business', 'commercial', 'construction', 'consumer', 'home', 'home_equity',
      'line_of_credit', 'loan', 'mortgage', 'overdraft', 'student',
    ],
  },
  other_liability: { isAsset: false, subtypes: ['other'] },
} as const satisfies Record<string, { isAsset: boolean; subtypes: readonly string[] }>;

export type AccountTypeName = keyof typeof ACCOUNT_TYPES;

export const ACCOUNT_TYPE_NAMES = Object.keys(ACCOUNT_TYPES) as [
  AccountTypeName,
  ...AccountTypeName[],
];

export function subtypesOf(type: AccountTypeName): readonly string[] {
  return ACCOUNT_TYPES[type].subtypes;
}
