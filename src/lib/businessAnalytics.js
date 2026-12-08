// ============================================================================
// APEX — Canonical Business Credit Attribution & Reconciliation Engine
// Matches Postgres `get_agent_business_breakdown` & `get_team_business_breakdown`
// 1-for-1 for RD, FD, and Pension business calculations and period filtering.
// ============================================================================

export const MINIMUM_PAYOUT_THRESHOLD = 100

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

/**
 * Normalizes a policy/payment into one of 'RD' | 'FD' | 'PENS'.
 */
export function resolvePlanCategory(plan, payment = null) {
  const rawType = String(plan?.planType || plan?.plan_type || payment?.planType || payment?.plan_type || '').trim().toUpperCase()
  const rawCode = String(plan?.planCode || plan?.plan_code || plan?.type || payment?.planCode || payment?.plan_code || '').trim().toUpperCase()
  if (rawType.startsWith('PENS') || rawCode.startsWith('PENS')) return 'PENS'
  if (rawType.startsWith('FD') || rawCode.startsWith('FD')) return 'FD'
  return 'RD'
}

/**
 * Returns true if the policy status allows business attribution.
 */
export function isQualifyingPolicy(pol) {
  if (!pol) return false
  const status = String(pol.status || 'active').trim().toLowerCase()
  return status !== 'cancelled' && status !== 'rejected'
}

/**
 * Returns true if the payment status represents a credited payment event.
 */
export function isQualifyingPayment(pay) {
  if (!pay) return false
  const status = String(pay.status || 'completed').trim().toLowerCase()
  return !['reversed', 'cancelled', 'failed', 'pending', 'rejected'].includes(status)
}

/**
 * Parses a date or timestamp in Asia/Kolkata IST calendar parts `{ year, month, day, dateStr }`.
 * Bare YYYY-MM-DD strings stay in their literal IST calendar date.
 */
export function parseIstPeriod(dateInput, fallbackInput = null) {
  const candidate = dateInput || fallbackInput
  if (!candidate) return null

  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number)
      if (y && m && d) {
        return { year: y, month: m, day: d, dateStr: trimmed }
      }
    }
  }

  let dt
  if (candidate instanceof Date) {
    dt = candidate
  } else if (typeof candidate === 'object' && candidate?.seconds != null) {
    dt = new Date(candidate.seconds * 1000)
  } else if (typeof candidate?.toDate === 'function') {
    dt = candidate.toDate()
  } else {
    dt = new Date(candidate)
  }

  if (!dt || Number.isNaN(dt.getTime())) {
    if (fallbackInput && dateInput) return parseIstPeriod(fallbackInput, null)
    return null
  }

  try {
    const isoDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dt)
    const [y, m, d] = isoDay.split('-').map(Number)
    if (y && m && d) {
      return { year: y, month: m, day: d, dateStr: isoDay }
    }
  } catch {
    // Fallback below
  }

  const y = dt.getFullYear()
  const m = dt.getMonth() + 1
  const d = dt.getDate()
  return {
    year: y,
    month: m,
    day: d,
    dateStr: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
  }
}

/**
 * Current IST `{ month, year }`.
 */
export function getCurrentIstMonthYear(now = new Date()) {
  const parts = parseIstPeriod(now)
  return {
    month: parts?.month || (new Date().getMonth() + 1),
    year: parts?.year || new Date().getFullYear(),
  }
}

/**
 * Extracts canonical, single-counted business credit events from qualifying payments & policies:
 * - RD: Each qualifying installment payment credits that installment's actual amount in its IST payment month.
 *       Never annualized (*12) and never duplicated across months.
 * - FD & PENS: Credited once per policy using the earliest qualifying payment date for attribution.
 */
export function extractCanonicalBusinessEvents({
  policies = [],
  payments = [],
  allowedAgentIds = null,
} = {}) {
  const polById = new Map()
  const polByNumber = new Map()

  ;(policies || []).forEach((p) => {
    if (!p) return
    if (p.id) polById.set(p.id, p)
    const pNo = p.policyNumber || p.policy_number || p.planAccountNumber
    if (pNo) polByNumber.set(pNo, p)
  })

  const groupedValid = []
  const seenPaymentIds = new Set()

  ;(payments || []).forEach((pay) => {
    if (!pay || !isQualifyingPayment(pay)) return
    const pid = pay.id || `${pay.policyId || pay.policy_id}::inst-${pay.installmentNumber || pay.installment_number || 1}::${pay.paidDate || pay.paid_date || ''}`
    if (seenPaymentIds.has(pid)) return
    seenPaymentIds.add(pid)

    const pol =
      polById.get(pay.policyId || pay.policy_id || pay.planId) ||
      polByNumber.get(pay.planAccountNumber || pay.policyNumber || pay.policy_number)

    if (!pol || !isQualifyingPolicy(pol)) return

    const agentId = pol.agentId || pol.agent_id || pay.agentId || pay.agent_id
    if (!agentId) return
    if (allowedAgentIds && !allowedAgentIds.has(agentId)) return

    const category = resolvePlanCategory(pol, pay)
    const period = parseIstPeriod(
      pay.paidDate || pay.paid_date,
      pol.startDate || pol.start_date || pay.createdAt || pay.created_at
    )
    if (!period) return

    const installmentNumber = Math.max(1, Number(pay.installmentNumber ?? pay.installment_number ?? 1))
    const rawPayAmt = Number(pay.amount) || 0
    const monthlyAmt = Number(pol.monthlyAmount ?? pol.monthly_amount ?? pol.installmentAmount ?? 0)
    const fdAmt = Number(pol.fdAmount ?? pol.fd_amount ?? 0)

    const creditAmount =
      category === 'RD'
        ? round2(rawPayAmt > 0 ? rawPayAmt : monthlyAmt)
        : round2(fdAmt > 0 ? fdAmt : rawPayAmt)

    if (creditAmount <= 0) return

    const creditedTs = (() => {
      const d = new Date(pay.paidDate || pay.paid_date || pay.createdAt || pay.created_at || period.dateStr)
      return Number.isNaN(d.getTime()) ? 0 : d.getTime()
    })()

    groupedValid.push({
      id: pay.id || pid,
      paymentId: pay.id || pid,
      policyId: pol.id || pay.policyId || pay.policy_id,
      agentId,
      agentName: pol.agentName || pol.profiles?.name || pay.agentName || '—',
      agentCode: pol.agentCode || pol.profiles?.sponsor_code || pay.agentCode || '—',
      policyNumber: pol.policyNumber || pol.policy_number || pol.planAccountNumber || pay.planAccountNumber || '—',
      customerId: pol.customerId || pol.customer_id || pay.customerId || pay.customer_id || null,
      customerCode: pol.customerAccount || pol.customers?.customer_id || '—',
      customerName: pay.customerName || pol.customerName || pol.customers?.name || '—',
      planCode: pol.planCode || pol.plan_code || pol.type || category,
      productCode: pol.productCode || pol.product_code || null,
      category,
      installmentNumber,
      businessDate: period.dateStr,
      month: period.month,
      year: period.year,
      creditAmount,
      status: String(pay.status || 'completed').toLowerCase(),
      creditedTs,
    })
  })

  // Deduplicate FD and PENS to earliest qualifying payment per policy
  groupedValid.sort((a, b) => {
    const dateCmp = a.businessDate.localeCompare(b.businessDate)
    if (dateCmp !== 0) return dateCmp
    if (a.installmentNumber !== b.installmentNumber) return a.installmentNumber - b.installmentNumber
    if (a.creditedTs !== b.creditedTs) return a.creditedTs - b.creditedTs
    return String(a.paymentId).localeCompare(String(b.paymentId))
  })

  const singleDepositSeen = new Set()
  const canonicalEvents = []

  for (const ev of groupedValid) {
    if (ev.category === 'FD' || ev.category === 'PENS') {
      const polKey = ev.policyId || ev.policyNumber
      if (singleDepositSeen.has(polKey)) continue
      singleDepositSeen.add(polKey)
    }
    canonicalEvents.push(ev)
  }

  return canonicalEvents.sort((a, b) => {
    const dateCmp = b.businessDate.localeCompare(a.businessDate)
    if (dateCmp !== 0) return dateCmp
    if (b.creditedTs !== a.creditedTs) return b.creditedTs - a.creditedTs
    return b.installmentNumber - a.installmentNumber
  })
}

/**
 * Summarizes an agent's business breakdown for a selected period (month/year or null = All Time)
 * plus period-attributed Fresh Business (always locked to a single calendar month/year).
 */
export function summarizeAgentBusiness({
  events = [],
  agentId = null,
  month = null,
  year = null,
  freshMonth = null,
  freshYear = null,
  now = new Date(),
} = {}) {
  const istNow = getCurrentIstMonthYear(now)
  const targetFreshMonth = freshMonth ? Number(freshMonth) : (month ? Number(month) : istNow.month)
  const targetFreshYear = freshYear ? Number(freshYear) : (year ? Number(year) : istNow.year)
  const hasMonth = month !== null && month !== undefined && month !== '' && month !== 'all'
  const hasYear = year !== null && year !== undefined && year !== '' && year !== 'all'
  const mNum = hasMonth ? Number(month) : null
  const yNum = hasYear ? Number(year) : null

  const scoped = agentId ? events.filter((e) => e.agentId === agentId) : events

  const selectedItems = scoped.filter((e) => {
    if (mNum !== null && e.month !== mNum) return false
    if (yNum !== null && e.year !== yNum) return false
    return true
  })

  const freshItems = scoped.filter(
    (e) => e.month === targetFreshMonth && e.year === targetFreshYear
  )

  const calcTotals = (list) => {
    let rd = 0
    let fd = 0
    let pension = 0
    let rdInst = 0
    const rdPolicies = new Set()
    const fdPolicies = new Set()
    const pensPolicies = new Set()
    const allPolicies = new Set()

    list.forEach((ev) => {
      allPolicies.add(ev.policyId || ev.policyNumber)
      if (ev.category === 'RD') {
        rd += ev.creditAmount
        rdInst += 1
        rdPolicies.add(ev.policyId || ev.policyNumber)
      } else if (ev.category === 'FD') {
        fd += ev.creditAmount
        fdPolicies.add(ev.policyId || ev.policyNumber)
      } else {
        pension += ev.creditAmount
        pensPolicies.add(ev.policyId || ev.policyNumber)
      }
    })

    const rdRounded = round2(rd)
    const fdRounded = round2(fd)
    const pensionRounded = round2(pension)

    return {
      totalBusiness: round2(rdRounded + fdRounded + pensionRounded),
      rdBusiness: rdRounded,
      fdBusiness: fdRounded,
      pensionBusiness: pensionRounded,
      rdPoliciesCount: rdPolicies.size,
      rdInstallmentsCount: rdInst,
      fdPoliciesCount: fdPolicies.size,
      pensionPoliciesCount: pensPolicies.size,
      totalPoliciesCount: allPolicies.size,
    }
  }

  const totalStats = calcTotals(selectedItems)
  const freshStats = calcTotals(freshItems)

  return {
    agentId,
    month: mNum,
    year: yNum,
    freshMonth: targetFreshMonth,
    freshYear: targetFreshYear,
    ...totalStats,
    freshBusiness: freshStats.totalBusiness,
    freshRdBusiness: freshStats.rdBusiness,
    freshFdBusiness: freshStats.fdBusiness,
    freshPensionBusiness: freshStats.pensionBusiness,
    freshItems,
    items: selectedItems,
  }
}

/**
 * Generates last N IST months business series from canonical events.
 */
export function buildMonthlyBusinessSeries({
  events = [],
  agentId = null,
  monthsCount = 6,
  now = new Date(),
} = {}) {
  const istNow = getCurrentIstMonthYear(now)
  const scoped = agentId ? events.filter((e) => e.agentId === agentId) : events
  const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  const result = []
  for (let offset = monthsCount - 1; offset >= 0; offset -= 1) {
    const dt = new Date(istNow.year, istNow.month - 1 - offset, 1)
    const m = dt.getMonth() + 1
    const y = dt.getFullYear()
    const total = scoped
      .filter((e) => e.month === m && e.year === y)
      .reduce((s, e) => s + e.creditAmount, 0)
    result.push({
      month: MONTH_SHORT[m - 1],
      monthNum: m,
      year: y,
      Business: round2(total),
    })
  }
  return result
}

/**
 * Pure payout threshold evaluator mirroring Postgres `generate_monthly_payouts`:
 * Evaluates minimum ₹100.00 against net payout amount (gross - 5% TDS - 5% Admin).
 * Does not modify earned commission ledger amounts or deduction rates.
 */
export function evaluatePayoutEligibility(grossAmount, minimumThreshold = MINIMUM_PAYOUT_THRESHOLD) {
  const gross = round2(Math.max(0, Number(grossAmount) || 0))
  const tds = round2(gross * 0.05)
  const adminCharge = round2(gross * 0.05)
  const net = round2(gross - tds - adminCharge)
  return {
    grossAmount: gross,
    tdsAmount: tds,
    adminCharge,
    netAmount: net,
    eligible: net >= minimumThreshold,
    minimumThreshold,
  }
}
