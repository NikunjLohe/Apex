/**
 * Canonical Payout Field Resolution Helpers
 *
 * Provides a unified resolution precedence across all UI components, export functions,
 * and summary metrics. Canonical fields (set by calculation engines/reconciliation scripts)
 * take strict precedence over legacy alias fields, while preserving legitimate 0 values via
 * nullish coalescing (??).
 */

/**
 * Gross Commission Resolution:
 * Precedence: grossAmount ?? grossCommission ?? totalAmount ?? 0
 */
export function getPayoutGross(payout) {
  if (!payout) return 0
  return payout.grossAmount ?? payout.grossCommission ?? payout.totalAmount ?? 0
}

/**
 * TDS Resolution:
 * Precedence: tdsAmount ?? tds ?? 0
 */
export function getPayoutTds(payout) {
  if (!payout) return 0
  return payout.tdsAmount ?? payout.tds ?? 0
}

/**
 * Admin Charge Resolution:
 * Precedence: adminCharge ?? adminFee ?? 0
 */
export function getPayoutAdminCharge(payout) {
  if (!payout) return 0
  return payout.adminCharge ?? payout.adminFee ?? 0
}

/**
 * Net Payable Resolution:
 * Precedence: netAmount ?? netPayable ?? amount ?? totalAmount ?? 0
 */
export function getPayoutNet(payout) {
  if (!payout) return 0
  return payout.netAmount ?? payout.netPayable ?? payout.amount ?? payout.totalAmount ?? 0
}

/**
 * Builds reconciled payout export datasets for Payouts.jsx Excel export.
 * - Associates commissions strictly to the payouts being exported (via `payout_id`,
 *   including carried-forward entries from earlier months/years, plus a safe legacy
 *   fallback for historical `allocated`/`paid` rows lacking `payout_id`).
 * - Strictly excludes `unpaid` (held < ₹100 or unallocated) and `reversed` rows.
 * - Iterates `payoutsList` directly so per-agent `policiesCount`, Sheet 1 `TOTALS`,
 *   Sheet 2 (`Policy Details`), and Sheet 3 (`Commission Details`) always reconcile.
 */
export function buildPayoutExportData({
  payoutsList = [],
  payoutLinkedComms = [],
  cycleComms = [],
  usersMap = {},
  rankNumberToCode = {},
  selectedMonth,
  selectedYear,
} = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
  const targetMonth = Number(selectedMonth) || 0
  const targetYear = Number(selectedYear) || 0
  const targetYm = targetYear * 100 + targetMonth

  const payoutById = new Map()
  const payoutByAgentId = new Map()
  ;(payoutsList || []).forEach((p) => {
    if (!p?.id) return
    payoutById.set(p.id, p)
    if (p.agentId && !payoutByAgentId.has(p.agentId)) {
      payoutByAgentId.set(p.agentId, p)
    }
  })

  // Deduplicate candidate commissions across payout-linked (multi-month carry-forward) + cycle rows
  const seenCommIds = new Set()
  const commsByPayoutId = new Map()
  const exportComms = []

  const attachComm = (pDocId, c) => {
    if (!commsByPayoutId.has(pDocId)) commsByPayoutId.set(pDocId, [])
    commsByPayoutId.get(pDocId).push(c)
    exportComms.push(c)
  }

  // 1. Authoritative payout_id-linked entries (includes carried-forward prior-month rows)
  ;(payoutLinkedComms || []).forEach((c) => {
    if (!c) return
    const cid = c.id || `${c.payoutId}:${c.agentId}:${c.policyId}:${c.installmentNumber}:${c.amount}`
    if (seenCommIds.has(cid)) return
    const status = String(c.status || '').toLowerCase()
    if (status === 'unpaid' || status === 'reversed') return
    if (c.payoutId && payoutById.has(c.payoutId)) {
      seenCommIds.add(cid)
      attachComm(c.payoutId, c)
    }
  })

  // 2. Cycle rows: link any missing payout_id matches OR legacy allocated/paid rows lacking payout_id
  ;(cycleComms || []).forEach((c) => {
    if (!c) return
    const cid = c.id || `${c.payoutId || 'legacy'}:${c.agentId}:${c.policyId}:${c.installmentNumber}:${c.amount}`
    if (seenCommIds.has(cid)) return
    const status = String(c.status || '').toLowerCase()
    if (status === 'unpaid' || status === 'reversed') return

    if (c.payoutId) {
      if (payoutById.has(c.payoutId)) {
        seenCommIds.add(cid)
        attachComm(c.payoutId, c)
      }
      return
    }

    // Legacy fallback: pre-FK allocated/paid rows from the exact selected cycle
    if (
      (status === 'allocated' || status === 'paid') &&
      Number(c.month) === targetMonth &&
      Number(c.year) === targetYear
    ) {
      const legacyPayout = payoutByAgentId.get(c.agentId)
      if (legacyPayout) {
        seenCommIds.add(cid)
        attachComm(legacyPayout.id, c)
      }
    }
  })

  // 3. Build agent summaries directly from payoutsList
  const agentSummaries = []
  let totalGross = 0
  let totalCommission = 0
  let totalMfa = 0
  let totalCmd = 0
  let totalTds = 0
  let totalAdmin = 0
  let totalNet = 0
  let totalEntries = 0
  let totalCarriedForwardEntries = 0

  ;(payoutsList || []).forEach((pDoc) => {
    if (!pDoc) return
    const agentId = pDoc.agentId
    const u = usersMap[agentId] || {}
    const pComms = commsByPayoutId.get(pDoc.id) || []

    const gross = round2(getPayoutGross(pDoc))
    const mfaReward = round2(pDoc.mfaAmount || 0)
    const cmdAward = round2(pDoc.cmdAmount || 0)
    const commissionOnly = round2(pDoc.commissionAmount ?? (gross - mfaReward - cmdAward))
    const tds = round2(getPayoutTds(pDoc))
    const adminCharge = round2(getPayoutAdminCharge(pDoc))
    const net = round2(getPayoutNet(pDoc))
    const policiesCount = pComms.length > 0 ? pComms.length : Number(pDoc.policiesCount || 0)
    const carriedForwardCount = pComms.filter((c) => {
      const cYm = (Number(c.year) || 0) * 100 + (Number(c.month) || 0)
      return cYm > 0 && targetYm > 0 && cYm < targetYm
    }).length

    totalGross += gross
    totalCommission += commissionOnly
    totalMfa += mfaReward
    totalCmd += cmdAward
    totalTds += tds
    totalAdmin += adminCharge
    totalNet += net
    totalEntries += policiesCount
    totalCarriedForwardEntries += carriedForwardCount

    const bank = u.bankDetails || {}
    const hasBankDetails = Boolean(bank.bankName?.trim() && bank.accountNumber?.trim() && bank.ifscCode?.trim())
    const rankNum = u.rank || pComms[0]?.receivingRank || null

    agentSummaries.push({
      agentId,
      agentCode: u.sponsorCode || u.agentCode || pDoc.agentCode || '—',
      agentName: u.name || pDoc.agentName || pComms[0]?.agentName || '—',
      rank: rankNum ? `${rankNum} (${rankNumberToCode[rankNum] || ''})` : 'Rank 1',
      pan: u.pan || u.panNumber || pDoc.panNumber || '—',
      accountHolder: bank.accountHolderName?.trim() || u.name || pDoc.agentName || (hasBankDetails ? '—' : 'Bank Details Pending'),
      bankName: bank.bankName?.trim() || (hasBankDetails ? '—' : 'Bank Details Pending'),
      accountNumber: bank.accountNumber?.trim() || (hasBankDetails ? '—' : 'Bank Details Pending'),
      ifsc: bank.ifscCode?.trim() || (hasBankDetails ? '—' : 'Bank Details Pending'),
      branch: bank.branch?.trim() || (hasBankDetails ? '—' : 'Bank Details Pending'),
      policiesCount,
      carriedForwardCount,
      grossCommission: commissionOnly,
      mfaReward,
      cmdAward,
      grossTotal: gross,
      lifeBusiness: pDoc.lifeBusiness ?? null,
      tds,
      adminCharge,
      otherDeductions: 0,
      netPayable: net,
      payoutId: pDoc.id || '—',
      status: pDoc.status || 'generated',
    })
  })

  const uniquePolicies = new Set(exportComms.map((c) => c.policyNumber || c.policyId).filter(Boolean))
  const uniqueCustomers = new Set(exportComms.map((c) => c.customerAccount || c.customerId).filter(Boolean))

  return {
    agentSummaries,
    exportComms,
    totals: {
      totalGross: round2(totalGross),
      totalCommission: round2(totalCommission),
      totalMfa: round2(totalMfa),
      totalCmd: round2(totalCmd),
      totalTds: round2(totalTds),
      totalAdmin: round2(totalAdmin),
      totalNet: round2(totalNet),
      totalEntries,
      totalCarriedForwardEntries,
      uniquePoliciesCount: uniquePolicies.size,
      uniqueCustomersCount: uniqueCustomers.size,
    },
  }
}
