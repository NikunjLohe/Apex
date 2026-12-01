// ============================================================================
// APEX — Annual CMD Awards Calculation Engine (Indian Financial Year: Apr–Mar)
// ----------------------------------------------------------------------------
// Pure JS mirror matching Postgres `20261202_cmd_annual_awards.sql` 1-for-1:
// - Indian Financial Year: 1 April (fyStartYear) to 31 March (fyStartYear + 1) IST.
// - Independent per FY: resets to ₹0 on 1 April every year (zero carry-forward).
// - Tenure Weighting (same percentages as MFA, standalone):
//     1 Year = 25% | 2 Years = 50% | 3 Years & Above = 100%.
// - RD: Counts actual completed monthly installments paid within the selected FY
//       (IST payment date), weighted by policy tenure; never full principal upfront;
//       never unpaid/pending/failed/reversed/duplicate installments.
// - FD & Pension: Single qualifying deposit once per policy on earliest completed
//       payment date (IST FY), weighted by policy tenure.
// - Ranks 1–10: Official annual CMD targets & cash rewards.
// - Ranks 11–18: Preserve existing CMD targets & rewards unchanged.
// - Historical records & finalized FYs remain read-only; mid-year rank changes
//   never silently overwrite an initialized/earned snapshot.
// ============================================================================
import {
  CMD_ANNUAL_SLABS,
  getCmdSlabForRank,
  getPolicyTermYears,
} from '../data/compensation.js'
import {
  parseIstPeriod,
  resolvePlanCategory,
  isQualifyingPolicy,
} from './businessAnalytics.js'

const MONTH_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

function isAdminUser(agent) {
  return Boolean(
    agent?.isSuperAdmin ||
      agent?.is_super_admin ||
      agent?.isAdmin ||
      agent?.is_admin ||
      String(agent?.role || '').toLowerCase() === 'super_admin' ||
      String(agent?.role || '').toLowerCase() === 'admin'
  )
}

/**
 * Policy tenure credit weight percentage for CMD Annual Awards:
 * 1Y = 25%, 2Y = 50%, 3Y+ = 100%.
 */
export function getCmdTenureWeightPercentage(durationYears) {
  const yrs = Math.max(1, Math.round(Number(durationYears) || 1))
  if (yrs <= 1) return 25
  if (yrs === 2) return 50
  return 100
}

/**
 * Resolve Indian Financial Year start year for a date/timestamp in IST.
 * April–December (months 4–12) => year; January–March (months 1–3) => year - 1.
 */
export function getFinancialYearForDate(dateInput) {
  const ist = parseIstPeriod(dateInput)
  if (!ist) return null
  return ist.month >= 4 ? ist.year : ist.year - 1
}

/**
 * Current IST Financial Year metadata.
 */
export function getCurrentIstFinancialYear(now = new Date()) {
  const ist = parseIstPeriod(now)
  const fyStartYear = ist ? (ist.month >= 4 ? ist.year : ist.year - 1) : new Date().getFullYear()
  return {
    ...getFinancialYearBounds(fyStartYear),
    currentIstMonth: ist?.month || (new Date().getMonth() + 1),
    currentIstYear: ist?.year || new Date().getFullYear(),
    currentIstDate: ist?.dateStr || '',
  }
}

/**
 * Exact bounds for Indian Financial Year starting 1 April `fyStartYear`.
 */
export function getFinancialYearBounds(fyStartYear) {
  const startYear = Number(fyStartYear) || 2026
  const endYear = startYear + 1
  const shortEnd = String(endYear).slice(-2)
  return {
    fyStartYear: startYear,
    fyEndYear: endYear,
    fyLabel: `FY ${startYear}-${shortEnd}`,
    fyDisplayLabel: `FY ${startYear}–${shortEnd}`,
    fyStartDate: `${startYear}-04-01`,
    fyEndDate: `${endYear}-03-31`,
  }
}

/**
 * Ordered 12 calendar months (April -> March) for a financial year.
 */
export function getFinancialYearMonths(fyStartYear) {
  const startYear = Number(fyStartYear) || 2026
  const list = []
  for (let seq = 1; seq <= 12; seq += 1) {
    const month = seq <= 9 ? seq + 3 : seq - 9
    const year = seq <= 9 ? startYear : startYear + 1
    list.push({
      seq,
      month,
      year,
      label: `${MONTH_SHORT[month - 1]} ${year}`,
    })
  }
  return list
}

export function isClosedCmdFinancialYear(fyStartYear, now = new Date()) {
  const fy = Number(fyStartYear)
  if (!fy) return false
  return fy < getCurrentIstFinancialYear(now).fyStartYear
}

export function isFutureCmdFinancialYear(fyStartYear, now = new Date()) {
  const fy = Number(fyStartYear)
  if (!fy) return false
  return fy > getCurrentIstFinancialYear(now).fyStartYear
}

/**
 * Strict payment check for CMD: ONLY explicitly completed payments qualify.
 * Excludes unpaid, pending, failed, reversed, cancelled, rejected.
 */
export function isQualifyingCmdPayment(pay) {
  if (!pay) return false
  const status = String(pay.status || '').trim().toLowerCase()
  return status === 'completed'
}

/**
 * Extract canonical, deduplicated, tenure-weighted CMD contributions for a
 * selected Indian Financial Year (April 1 – March 31 IST).
 *
 * - RD: Each distinct completed installment (policyId + installmentNumber)
 *       counts ONCE in the IST month & FY it was paid, weighted 25%/50%/100%.
 *       Never counts full RD principal upfront; resets automatically on 1 April.
 * - FD & Pension: Earliest completed deposit counts ONCE in its IST FY,
 *       weighted 25%/50%/100%.
 */
export function extractCmdContributions({
  policies = [],
  payments = [],
  fyStartYear,
  agentId = null,
} = {}) {
  const targetFy = Number(fyStartYear)
  if (!targetFy) return []
  const bounds = getFinancialYearBounds(targetFy)

  const polById = new Map()
  const polByNumber = new Map()
  ;(policies || []).forEach((p) => {
    if (!p) return
    if (p.id) polById.set(p.id, p)
    const pNo = p.policyNumber || p.policy_number || p.planAccountNumber
    if (pNo) polByNumber.set(pNo, p)
  })

  // Step 1: Collect all completed payment candidates across all time first so
  // duplicate RD installments or duplicate FD/Pension deposits are strictly rejected
  // across FY boundaries as well as within the same FY.
  const candidates = []
  const seenPaymentIds = new Set()

  ;(payments || []).forEach((pay) => {
    if (!isQualifyingCmdPayment(pay)) return
    const pid = pay.id || `${pay.policyId || pay.policy_id}::inst-${pay.installmentNumber || pay.installment_number || 1}::${pay.paidDate || pay.paid_date || ''}`
    if (seenPaymentIds.has(pid)) return
    seenPaymentIds.add(pid)

    const pol =
      polById.get(pay.policyId || pay.policy_id || pay.planId) ||
      polByNumber.get(pay.planAccountNumber || pay.policyNumber || pay.policy_number)

    if (!pol || !isQualifyingPolicy(pol)) return

    const polAgentId = pol.agentId || pol.agent_id || pay.agentId || pay.agent_id
    if (!polAgentId) return
    if (agentId && polAgentId !== agentId) return

    const paymentTs = pay.paidDate || pay.paid_date || pay.createdAt || pay.created_at
    if (!paymentTs) return
    const period = parseIstPeriod(paymentTs)
    if (!period) return

    const planType = resolvePlanCategory(pol, pay) // 'RD' | 'FD' | 'PENS'
    const durationYears = getPolicyTermYears(pol)
    const weightPercentage = getCmdTenureWeightPercentage(durationYears)
    const installmentNumber = Math.max(1, Number(pay.installmentNumber ?? pay.installment_number ?? 1))

    const rawPayAmt = Number(pay.amount) || 0
    const monthlyAmt = Number(pol.monthlyAmount ?? pol.monthly_amount ?? pol.installmentAmount ?? 0)
    const fdAmt = Number(pol.fdAmount ?? pol.fd_amount ?? 0)

    const rawBusinessAmount =
      planType === 'RD'
        ? round2(rawPayAmt > 0 ? rawPayAmt : monthlyAmt)
        : round2(fdAmt > 0 ? fdAmt : rawPayAmt)

    if (rawBusinessAmount <= 0) return

    const creditedTs = (() => {
      const dt = new Date(paymentTs)
      return Number.isNaN(dt.getTime()) ? 0 : dt.getTime()
    })()

    const eventFy = period.month >= 4 ? period.year : period.year - 1

    candidates.push({
      id: pay.id || pid,
      paymentId: pay.id || pid,
      policyId: pol.id || pay.policyId || pay.policy_id,
      agentId: polAgentId,
      policyNumber: pol.policyNumber || pol.policy_number || pol.planAccountNumber || pay.planAccountNumber || '—',
      customerId: pol.customerId || pol.customer_id || pay.customerId || pay.customer_id || null,
      customerName: pay.customerName || pol.customerName || pol.customers?.name || '—',
      planCode: String(pol.planCode || pol.plan_code || pol.type || planType).toUpperCase(),
      planType,
      durationYears,
      installmentNumber,
      businessDate: period.dateStr,
      month: period.month,
      year: period.year,
      fyStartYear: eventFy,
      rawBusinessAmount,
      weightPercentage,
      cmdEligibleAmount: round2((rawBusinessAmount * weightPercentage) / 100),
      creditedTs,
    })
  })

  // Step 2: Deterministic chronological sort before deduplication
  candidates.sort((a, b) => {
    const dateCmp = a.businessDate.localeCompare(b.businessDate)
    if (dateCmp !== 0) return dateCmp
    if (a.installmentNumber !== b.installmentNumber) return a.installmentNumber - b.installmentNumber
    if (a.creditedTs !== b.creditedTs) return a.creditedTs - b.creditedTs
    return String(a.paymentId).localeCompare(String(b.paymentId))
  })

  // Step 3: Deduplicate RD by (policyId, installmentNumber) and FD/PENS by (policyId)
  const seenRdInstallment = new Set()
  const seenSingleDeposit = new Set()
  const fyItems = []

  for (const ev of candidates) {
    if (ev.planType === 'RD') {
      const rdKey = `${ev.policyId}::inst-${ev.installmentNumber}`
      if (seenRdInstallment.has(rdKey)) continue
      seenRdInstallment.add(rdKey)
    } else {
      const polKey = ev.policyId || ev.policyNumber
      if (seenSingleDeposit.has(polKey)) continue
      seenSingleDeposit.add(polKey)
    }

    // Strict FY attribution window (1 April – 31 March IST)
    if (
      ev.fyStartYear === targetFy &&
      ev.businessDate >= bounds.fyStartDate &&
      ev.businessDate <= bounds.fyEndDate
    ) {
      fyItems.push(ev)
    }
  }

  return fyItems.sort((a, b) => {
    const dateCmp = b.businessDate.localeCompare(a.businessDate)
    if (dateCmp !== 0) return dateCmp
    if (b.creditedTs !== a.creditedTs) return b.creditedTs - a.creditedTs
    return b.installmentNumber - a.installmentNumber
  })
}

/**
 * Build 12-month (April -> March) breakdown array for a financial year.
 */
export function buildCmdMonthlyBreakdown(fyStartYear, contributions = []) {
  const months = getFinancialYearMonths(fyStartYear)
  const byYm = new Map()
  months.forEach((m) => {
    byYm.set(`${m.year}-${m.month}`, {
      month: m.month,
      year: m.year,
      label: m.label,
      rawTotal: 0,
      rdCmd: 0,
      fdCmd: 0,
      pensionCmd: 0,
      totalCmd: 0,
      rdInstallmentsCount: 0,
      entriesCount: 0,
    })
  })

  ;(contributions || []).forEach((c) => {
    const bucket = byYm.get(`${c.year}-${c.month}`)
    if (!bucket) return
    const raw = Number(c.rawBusinessAmount ?? c.raw_business_amount ?? 0)
    const eligible = Number(c.cmdEligibleAmount ?? c.cmd_eligible_amount ?? 0)
    const pType = String(c.planType ?? c.plan_type ?? 'RD').toUpperCase()
    bucket.rawTotal = round2(bucket.rawTotal + raw)
    bucket.totalCmd = round2(bucket.totalCmd + eligible)
    bucket.entriesCount += 1
    if (pType === 'RD') {
      bucket.rdCmd = round2(bucket.rdCmd + eligible)
      bucket.rdInstallmentsCount += 1
    } else if (pType === 'PENS') {
      bucket.pensionCmd = round2(bucket.pensionCmd + eligible)
    } else {
      bucket.fdCmd = round2(bucket.fdCmd + eligible)
    }
  })

  return months.map((m) => byYm.get(`${m.year}-${m.month}`))
}

/**
 * Compute or preserve an agent's annual CMD Award record for a financial year.
 * - If `existingRecord` is locked or belongs to a closed FY, returns it verbatim
 *   without recalculating against today's mutable profile/policy data.
 * - If `existingRecord` exists in an open FY, preserves its snapshotted rank,
 *   target, and reward so mid-year rank changes cannot silently rewrite it.
 */
export function calculateAgentCmdForFinancialYear({
  agent,
  policies = [],
  payments = [],
  fyStartYear,
  existingRecord = null,
  existingContributions = null,
  now = new Date(),
} = {}) {
  const targetFy = Number(fyStartYear) || getCurrentIstFinancialYear(now).fyStartYear
  const bounds = getFinancialYearBounds(targetFy)
  const closedFy = isClosedCmdFinancialYear(targetFy, now)
  const futureFy = isFutureCmdFinancialYear(targetFy, now)

  // Historical integrity: finalized/locked or closed stored snapshot is returned verbatim
  if (existingRecord && (existingRecord.isLocked || closedFy)) {
    return {
      record: {
        ...existingRecord,
        isClosedFy: closedFy,
        isFutureFy: futureFy,
      },
      contributions: Array.isArray(existingContributions) ? existingContributions : [],
      fromLockedSnapshot: true,
    }
  }

  const agentId = agent?.id || agent?.uid || existingRecord?.agentId
  const adminFlag = isAdminUser(agent)

  // Resolve snapshotted rank/target/reward (preserve existing FY snapshot if initialized!)
  let rankSnapshot
  let rankCodeSnapshot
  let rankNameSnapshot
  let cmdTarget
  let cmdReward

  if (existingRecord) {
    rankSnapshot = Number(existingRecord.rankSnapshot ?? agent?.rank ?? 1)
    const slab = getCmdSlabForRank(rankSnapshot)
    rankCodeSnapshot = existingRecord.rankCodeSnapshot || slab.code
    rankNameSnapshot = existingRecord.rankNameSnapshot || slab.name
    cmdTarget = Number(existingRecord.cmdTarget ?? existingRecord.cmdTargetSnapshot ?? slab.cmdTarget ?? 0)
    cmdReward = Number(existingRecord.cmdReward ?? existingRecord.cmdRewardSnapshot ?? slab.cmdReward ?? 0)
  } else {
    const slab = getCmdSlabForRank(agent?.rank || 1)
    rankSnapshot = slab.rank
    rankCodeSnapshot = slab.code
    rankNameSnapshot = slab.name
    cmdTarget = adminFlag ? 0 : slab.cmdTarget
    cmdReward = adminFlag ? 0 : slab.cmdReward
  }

  const contributions = extractCmdContributions({
    policies,
    payments,
    fyStartYear: targetFy,
    agentId,
  })

  let rawBusinessTotal = 0
  let rdRawBusiness = 0
  let fdRawBusiness = 0
  let pensionRawBusiness = 0
  let totalCmdBusiness = 0
  let rdCmdBusiness = 0
  let fdCmdBusiness = 0
  let pensionCmdBusiness = 0
  let rdInstallmentsCount = 0

  contributions.forEach((c) => {
    rawBusinessTotal += c.rawBusinessAmount
    totalCmdBusiness += c.cmdEligibleAmount
    if (c.planType === 'RD') {
      rdRawBusiness += c.rawBusinessAmount
      rdCmdBusiness += c.cmdEligibleAmount
      rdInstallmentsCount += 1
    } else if (c.planType === 'PENS') {
      pensionRawBusiness += c.rawBusinessAmount
      pensionCmdBusiness += c.cmdEligibleAmount
    } else {
      fdRawBusiness += c.rawBusinessAmount
      fdCmdBusiness += c.cmdEligibleAmount
    }
  })

  rawBusinessTotal = round2(rawBusinessTotal)
  rdRawBusiness = round2(rdRawBusiness)
  fdRawBusiness = round2(fdRawBusiness)
  pensionRawBusiness = round2(pensionRawBusiness)
  totalCmdBusiness = round2(totalCmdBusiness)
  rdCmdBusiness = round2(rdCmdBusiness)
  fdCmdBusiness = round2(fdCmdBusiness)
  pensionCmdBusiness = round2(pensionCmdBusiness)

  let remainingAmount = 0
  let achievementPct = 0
  let isQualified = false
  let rewardEarned = 0
  let status = 'not_applicable'
  let awardPayoutStatus = 'not_eligible'

  if (cmdTarget > 0 && cmdReward > 0) {
    remainingAmount = round2(Math.max(0, cmdTarget - totalCmdBusiness))
    achievementPct = round2((totalCmdBusiness / cmdTarget) * 100)
    isQualified = totalCmdBusiness >= cmdTarget
    rewardEarned = isQualified ? cmdReward : 0

    if (isQualified) {
      status = 'achieved'
      awardPayoutStatus = existingRecord?.awardPayoutStatus === 'approved' || existingRecord?.awardPayoutStatus === 'paid'
        ? existingRecord.awardPayoutStatus
        : 'eligible'
    } else if (closedFy) {
      status = 'not_achieved'
      awardPayoutStatus = 'not_eligible'
    } else {
      status = 'in_progress'
      awardPayoutStatus = 'pending'
    }
  }

  const monthlyBreakdown = buildCmdMonthlyBreakdown(targetFy, contributions)

  return {
    record: {
      id: existingRecord?.id || null,
      agentId,
      agentName: existingRecord?.agentName || agent?.name || '—',
      sponsorCode: existingRecord?.sponsorCode || agent?.sponsorCode || '—',
      fyStartYear: bounds.fyStartYear,
      fyEndYear: bounds.fyEndYear,
      fyLabel: bounds.fyLabel,
      fyDisplayLabel: bounds.fyDisplayLabel,
      fyStartDate: bounds.fyStartDate,
      fyEndDate: bounds.fyEndDate,
      rankSnapshot,
      rankCodeSnapshot,
      rankNameSnapshot,
      agentStatusSnapshot: existingRecord?.agentStatusSnapshot || String(agent?.status || 'active').toLowerCase(),
      cmdTarget,
      cmdReward,
      rawBusinessTotal,
      rdRawBusiness,
      fdRawBusiness,
      pensionRawBusiness,
      totalCmdBusiness,
      rdCmdBusiness,
      fdCmdBusiness,
      pensionCmdBusiness,
      remainingAmount,
      achievementPct,
      isQualified,
      rewardEarned,
      status,
      awardPayoutStatus,
      rdInstallmentsCount,
      contributionsCount: contributions.length,
      monthlyBreakdown,
      isLocked: Boolean(existingRecord?.isLocked),
      isClosedFy: closedFy,
      isFutureFy: futureFy,
    },
    contributions,
    fromLockedSnapshot: false,
  }
}

/**
 * Compute full Admin batch for a financial year (preview / fallback mirror).
 */
export function calculateAdminCmdBatch({
  profiles = [],
  policies = [],
  payments = [],
  fyStartYear,
  existingRecords = [],
  existingContributions = [],
  now = new Date(),
} = {}) {
  const targetFy = Number(fyStartYear) || getCurrentIstFinancialYear(now).fyStartYear
  const recByAgent = new Map()
  ;(existingRecords || []).forEach((r) => {
    if (r?.agentId) recByAgent.set(r.agentId, r)
  })
  const contribByAgentExisting = new Map()
  ;(existingContributions || []).forEach((c) => {
    if (!c?.agentId) return
    if (!contribByAgentExisting.has(c.agentId)) contribByAgentExisting.set(c.agentId, [])
    contribByAgentExisting.get(c.agentId).push(c)
  })

  const fieldAgents = (profiles || []).filter((p) => p && !isAdminUser(p))
  const records = []
  const contribByAgent = {}

  fieldAgents.forEach((ag) => {
    const res = calculateAgentCmdForFinancialYear({
      agent: ag,
      policies,
      payments,
      fyStartYear: targetFy,
      existingRecord: recByAgent.get(ag.id) || null,
      existingContributions: contribByAgentExisting.get(ag.id) || null,
      now,
    })
    records.push(res.record)
    contribByAgent[ag.id] = res.contributions
  })

  records.sort((a, b) => {
    if (b.totalCmdBusiness !== a.totalCmdBusiness) return b.totalCmdBusiness - a.totalCmdBusiness
    return a.rankSnapshot - b.rankSnapshot
  })

  return {
    records,
    contribByAgent,
    summary: summarizeCmdBatch(records),
  }
}

export function summarizeCmdBatch(records = []) {
  let totalCmdBusiness = 0
  let totalRdCmd = 0
  let totalFdCmd = 0
  let totalPensionCmd = 0
  let totalRewardsEarned = 0
  let achievedCount = 0
  let notAchievedCount = 0

  ;(records || []).forEach((r) => {
    totalCmdBusiness += Number(r.totalCmdBusiness || 0)
    totalRdCmd += Number(r.rdCmdBusiness || 0)
    totalFdCmd += Number(r.fdCmdBusiness || 0)
    totalPensionCmd += Number(r.pensionCmdBusiness || 0)
    totalRewardsEarned += Number(r.rewardEarned || 0)
    if (r.status === 'achieved' || r.isQualified) achievedCount += 1
    else if (r.status === 'in_progress' || r.status === 'not_achieved') notAchievedCount += 1
  })

  return {
    totalTracked: (records || []).length,
    achievedCount,
    notAchievedCount,
    totalCmdBusiness: round2(totalCmdBusiness),
    totalRdCmd: round2(totalRdCmd),
    totalFdCmd: round2(totalFdCmd),
    totalPensionCmd: round2(totalPensionCmd),
    totalRewardsEarned: round2(totalRewardsEarned),
  }
}

export function getCmdStatusMessage({ status, remainingAmount, cmdReward, cmdTarget, fyDisplayLabel }) {
  if (status === 'not_applicable' || Number(cmdTarget) <= 0) {
    return `No annual CMD award target is configured for this rank in ${fyDisplayLabel || 'this financial year'}.`
  }
  if (status === 'achieved') {
    return `Congratulations! Annual CMD target achieved for ${fyDisplayLabel}. Cash reward of ₹${Number(cmdReward || 0).toLocaleString('en-IN')} unlocked.`
  }
  if (status === 'not_achieved') {
    return `Annual CMD target was not achieved for ${fyDisplayLabel}. No cash reward was earned for this financial year.`
  }
  return `Achieve ₹${Number(remainingAmount || 0).toLocaleString('en-IN')} more in tenure-weighted eligible business before 31 March to unlock your ₹${Number(cmdReward || 0).toLocaleString('en-IN')} annual CMD cash reward.`
}

/**
 * Pure Excel export dataset builder for Admin CMD Annual Awards report.
 */
export function buildCmdExcelSheetsData({ fyStartYear, records = [], contributionsByAgent = {} } = {}) {
  const bounds = getFinancialYearBounds(fyStartYear)
  const summary = summarizeCmdBatch(records)

  const summaryRows = [
    ['APEX MULTISOLUTIONS — ANNUAL CMD AWARDS REPORT'],
    ['Financial Year', bounds.fyDisplayLabel],
    ['Period (IST)', `${bounds.fyStartDate} to ${bounds.fyEndDate}`],
    ['Tenure Weights', '1 Year = 25% | 2 Years = 50% | 3 Years & Above = 100%'],
    [''],
    ['METRIC', 'VALUE'],
    ['Tracked Field Agents', summary.totalTracked],
    ['Qualified / Achieved Agents', summary.achievedCount],
    ['In Progress / Not Achieved', summary.notAchievedCount],
    ['Total Eligible CMD Business (₹)', summary.totalCmdBusiness],
    ['RD Weighted CMD Business (₹)', summary.totalRdCmd],
    ['FD Weighted CMD Business (₹)', summary.totalFdCmd],
    ['Pension Weighted CMD Business (₹)', summary.totalPensionCmd],
    ['Total Cash Rewards Unlocked (₹)', summary.totalRewardsEarned],
  ]

  const agentRows = (records || []).map((r, idx) => ({
    'Sr. No.': idx + 1,
    'Financial Year': r.fyLabel || bounds.fyLabel,
    'Agent Code': r.sponsorCode || '—',
    'Agent Name': r.agentName || '—',
    'Rank Snapshot': `${r.rankSnapshot} (${r.rankCodeSnapshot})`,
    'Raw Business (₹)': Number((r.rawBusinessTotal || 0).toFixed(2)),
    'RD Weighted (₹)': Number((r.rdCmdBusiness || 0).toFixed(2)),
    'FD Weighted (₹)': Number((r.fdCmdBusiness || 0).toFixed(2)),
    'Pension Weighted (₹)': Number((r.pensionCmdBusiness || 0).toFixed(2)),
    'Total CMD Eligible Business (₹)': Number((r.totalCmdBusiness || 0).toFixed(2)),
    'Annual CMD Target (₹)': Number((r.cmdTarget || 0).toFixed(2)),
    'Remaining (₹)': Number((r.remainingAmount || 0).toFixed(2)),
    'Achievement (%)': Number((r.achievementPct || 0).toFixed(2)),
    'Cash Reward Earned (₹)': Number((r.rewardEarned || 0).toFixed(2)),
    'Award Status': r.status || 'in_progress',
    'Payout Status': r.awardPayoutStatus || 'pending',
    'RD Installments': Number(r.rdInstallmentsCount || 0),
    'Locked': r.isLocked ? 'Yes' : 'No',
  }))

  const contribRows = []
  const recMap = new Map((records || []).map((r) => [r.agentId, r]))
  Object.entries(contributionsByAgent || {}).forEach(([aid, list]) => {
    const ag = recMap.get(aid)
    ;(list || []).forEach((c) => {
      contribRows.push({
        'Sr. No.': contribRows.length + 1,
        'Financial Year': bounds.fyLabel,
        'Payment Date (IST)': c.businessDate || '—',
        'Month / Year': `${MONTH_SHORT[(Number(c.month) || 1) - 1] || c.month} ${c.year}`,
        'Agent Code': ag?.sponsorCode || '—',
        'Agent Name': ag?.agentName || '—',
        'Policy Number': c.policyNumber || '—',
        'Customer Name': c.customerName || '—',
        'Plan Type': c.planType || 'RD',
        'Plan Code': c.planCode || '—',
        'Tenure (Years)': Number(c.durationYears || 1),
        'Credit Event': c.planType === 'RD' ? `Installment #${c.installmentNumber || 1}` : 'Deposit Credited',
        'Raw Business (₹)': Number((c.rawBusinessAmount || 0).toFixed(2)),
        'Tenure Weight (%)': Number(c.weightPercentage || 100),
        'CMD Eligible Business (₹)': Number((c.cmdEligibleAmount || 0).toFixed(2)),
      })
    })
  })

  return {
    bounds,
    summary,
    summaryRows,
    agentRows,
    contribRows,
  }
}

export { CMD_ANNUAL_SLABS, getCmdSlabForRank }
