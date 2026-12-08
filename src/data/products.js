// ============================================================================
// APEX JJ product catalogue (customer-facing plan names).
// ----------------------------------------------------------------------------
// Products are a DISPLAY / SELECTION layer only. Every product maps onto one of
// the existing internal categories (RD | FD | PENS) and a whole-year tenure, and
// policies keep their existing internal plan code (e.g. RD3Y / RD-3Y / FD5Y /
// PENS2Y). Commission, MFA, CMD, payout and business calculations therefore
// continue to run on plan_code / plan_type exactly as before.
//
// The chosen product is stored on policies.product_code. Policies created
// before products existed (product_code NULL) fall back to the default product
// for their category: RD -> JJMWP, FD -> JJSD, PENS -> JJGLMP.
// ============================================================================

export const PRODUCTS = {
  JJMWP: {
    code: 'JJMWP',
    name: 'JJ Monthly Wealth Plan',
    category: 'RD',
    categoryLabel: 'Recurring Deposit (RD)',
    tenures: [1, 2, 3, 4, 5],
    isCategoryDefault: true,
  },
  JJLP: {
    code: 'JJLP',
    name: 'JJ Lakh Pati Plus',
    category: 'RD',
    categoryLabel: 'Recurring Deposit (RD)',
    tenures: [2, 3],
    isCategoryDefault: false,
  },
  JJCFP: {
    code: 'JJCFP',
    name: 'JJ Child Future Plan',
    category: 'RD',
    categoryLabel: 'Education Plan (RD)',
    tenures: [3],
    isCategoryDefault: false,
  },
  JJSD: {
    code: 'JJSD',
    name: 'JJ Smart Deposit',
    category: 'FD',
    categoryLabel: 'Fixed Deposit (FD)',
    tenures: [1, 2, 3, 4, 5],
    isCategoryDefault: true,
  },
  JJGLMP: {
    code: 'JJGLMP',
    name: 'JJ Golden Life Monthly Plan',
    category: 'PENS',
    categoryLabel: 'Pension / Retirement Plan',
    tenures: [1, 2, 3, 4, 5],
    isCategoryDefault: true,
  },
}

/** Display order used by dropdowns. */
export const PRODUCT_LIST = ['JJMWP', 'JJLP', 'JJSD', 'JJGLMP', 'JJCFP'].map((c) => PRODUCTS[c])

export const DEFAULT_PRODUCT_BY_CATEGORY = { RD: 'JJMWP', FD: 'JJSD', PENS: 'JJGLMP' }

/** Normalise any plan type / plan code to 'RD' | 'FD' | 'PENS' (mirrors SQL resolve_plan_category). */
export function resolveCategory(planType, planCode) {
  const t = String(planType || '').toUpperCase().trim()
  const c = String(planCode || '').toUpperCase().trim()
  if (t.startsWith('PENS') || c.startsWith('PENS')) return 'PENS'
  if (t.startsWith('FD') || c.startsWith('FD')) return 'FD'
  return 'RD'
}

export function getProduct(code) {
  if (!code) return null
  return PRODUCTS[String(code).toUpperCase().trim()] || null
}

/** Tenure in whole years parsed from a plan code ('RD3Y', 'RD-3Y', 'PENS2Y'). */
function tenureFromCode(planCode) {
  const m = String(planCode || '').toUpperCase().match(/(\d+)Y$/)
  return m ? Number(m[1]) : null
}

/** Tenure (years) for a policy-like object or plan record. */
export function getTenureYears(record = {}) {
  const fromCode = tenureFromCode(record.planCode || record.plan_code || record.type || record.code)
  if (fromCode) return fromCode
  const explicit = Number(record.duration ?? record.policyYear ?? record.policy_year)
  if (explicit >= 1) return explicit
  const inst = Number(record.totalInstallments ?? record.total_installments)
  if (inst > 1) return Math.max(1, Math.round(inst / 12))
  return null
}

/**
 * Product for any policy / ledger / plan-like record.
 * Uses the stored product code when present (and consistent with the category),
 * otherwise the default product for the record's category.
 */
export function getProductForRecord(record = {}) {
  const category = resolveCategory(record.planType || record.plan_type, record.planCode || record.plan_code || record.type || record.code)
  const stored = getProduct(record.productCode || record.product_code)
  if (stored && stored.category === category) return stored
  return PRODUCTS[DEFAULT_PRODUCT_BY_CATEGORY[category]]
}

function yearsText(y) {
  return `${y} ${y === 1 ? 'Year' : 'Years'}`
}

/** e.g. 'JJMWP-3Y' */
export function productShortLabel(record = {}) {
  const product = getProductForRecord(record)
  const years = getTenureYears(record)
  return years ? `${product.code}-${years}Y` : product.code
}

/** e.g. 'JJ Monthly Wealth Plan (JJMWP) · 3 Years' */
export function productLongLabel(record = {}) {
  const product = getProductForRecord(record)
  const years = getTenureYears(record)
  return years ? `${product.name} (${product.code}) · ${yearsText(years)}` : `${product.name} (${product.code})`
}

/** e.g. 'JJ Monthly Wealth Plan' */
export function productName(record = {}) {
  return getProductForRecord(record).name
}

export function isTenureAllowed(productCode, years) {
  const p = getProduct(productCode)
  return Boolean(p && p.tenures.includes(Number(years)))
}

/**
 * Pick the internal plan code for a product + tenure.
 * Prefers an active plans_master row of the same category and duration so the
 * existing commission_master rows keep matching; otherwise falls back to the
 * compact code style (RD3Y / FD3Y / PENS3Y).
 */
export function resolveInternalPlanCode(productCode, years, plansMaster = []) {
  const product = getProduct(productCode)
  if (!product) throw new Error(`Unknown product ${productCode}`)
  const yrs = Number(years)
  if (!product.tenures.includes(yrs)) {
    throw new Error(`${product.name} (${product.code}) is not available for ${yearsText(yrs)}. Allowed: ${product.tenures.map(yearsText).join(', ')}.`)
  }
  // Pension policies always use the canonical PENS<n>Y code (required by enrollment & import).
  if (product.category === 'PENS') return `PENS${yrs}Y`
  const match = (plansMaster || []).find((p) => {
    if (String(p.status || 'active').toLowerCase() === 'inactive') return false
    if (resolveCategory(p.type || p.planType, p.code) !== product.category) return false
    return getTenureYears(p) === yrs
  })
  return match ? match.code : `${product.category}${yrs}Y`
}

/**
 * Parse a code typed in an Excel sheet. Accepts product codes with tenure
 * ('JJLP-2Y', 'JJLP2Y', 'jjsd 5y'). Returns { productCode, years } or null if the
 * value is not a product code (legacy codes like RD3Y are handled by callers).
 */
export function parseProductCode(value) {
  const v = String(value || '').toUpperCase().replace(/\s+/g, '').trim()
  const m = v.match(/^(JJMWP|JJLP|JJCFP|JJSD|JJGLMP)-?(\d+)Y?$/)
  if (m) return { productCode: m[1], years: Number(m[2]) }
  const bare = v.match(/^(JJMWP|JJLP|JJCFP|JJSD|JJGLMP)$/)
  if (bare) return { productCode: bare[1], years: null }
  return null
}

/** Products available for a given category (used to filter dropdowns). */
export function productsForCategory(category) {
  return PRODUCT_LIST.filter((p) => p.category === category)
}

/** Products that sell through a given internal plan (category + tenure). Used by admin settings. */
export function productsForPlan(planType, planCode, years) {
  const category = resolveCategory(planType, planCode)
  const yrs = Number(years) || getTenureYears({ planCode })
  return PRODUCT_LIST.filter((p) => p.category === category && (!yrs || p.tenures.includes(yrs)))
}
