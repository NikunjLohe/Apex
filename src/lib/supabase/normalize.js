// ============================================================================
// APEX Supabase Data Access Layer — Field Normalization Helpers
// ============================================================================

export function normalizeProfile(p) {
  if (!p) return null
  return {
    uid: p.id,
    id: p.id,
    email: p.email,
    name: p.name,
    phone: p.phone,
    sponsorCode: p.sponsor_code,
    sponsorId: p.sponsor_id,
    referredBy: p.sponsor_id,
    rank: p.rank,
    role: p.role,
    isSuperAdmin: p.is_super_admin,
    isAdmin: p.is_admin,
    branchId: p.branch_id,
    status: p.status,
    panNumber: p.pan_number,
    bankDetails: p.bank_details || {},
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  }
}

export function normalizeCustomer(c) {
  if (!c) return null
  return {
    id: c.id,
    customerId: c.customer_id,
    accountNumber: c.customer_id,
    name: c.name,
    phone: c.phone,
    email: c.email,
    address: c.address,
    branchId: c.branch_id,
    enrolledBy: c.enrolled_by,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }
}

export function normalizePolicy(pol) {
  if (!pol) return null
  return {
    id: pol.id,
    policyNumber: pol.policy_number,
    planAccountNumber: pol.policy_number,
    customerId: pol.customer_id,
    agentId: pol.agent_id,
    type: pol.plan_code,
    planCode: pol.plan_code,
    planType: pol.plan_type,
    productCode: pol.product_code || null,
    policyYear: pol.policy_year,
    installmentAmount: Number(pol.installment_amount || pol.monthly_amount || 0),
    monthlyAmount: Number(pol.monthly_amount || pol.installment_amount || 0),
    fdAmount: Number(pol.fd_amount || 0),
    totalInstallments: pol.total_installments,
    paidInstallments: pol.paid_installments,
    totalPaid: Number(pol.total_paid || 0),
    maturityAmount: Number(pol.maturity_amount || 0),
    status: pol.status,
    startDate: pol.start_date,
    maturityDate: pol.maturity_date,
    nextDueDate: pol.next_due_date,
    createdAt: pol.created_at,
    customerName: pol.customers?.name || pol.customer_name || pol.customerName || '—',
    customerAccount: pol.customers?.customer_id || pol.customer_account || pol.customerAccount || '—',
    agentName: pol.profiles?.name || pol.agent_name || pol.agentName || '—',
  }
}

export function normalizePayment(pay) {
  if (!pay) return null
  return {
    id: pay.id,
    policyId: pay.policy_id,
    customerId: pay.customer_id,
    agentId: pay.agent_id,
    branchId: pay.branch_id,
    installmentNumber: pay.installment_number,
    amount: Number(pay.amount || 0),
    paymentMode: pay.payment_mode,
    transactionRef: pay.transaction_ref,
    chequeNumber: pay.cheque_number,
    bankName: pay.bank_name,
    notes: pay.notes,
    paidDate: pay.paid_date,
    dueDate: pay.due_date,
    receiptNumber: pay.receipt_number,
    status: pay.status,
    createdAt: pay.created_at,
    customerName: pay.customers?.name || pay.customer_name || pay.customerName || '—',
    agentName: pay.profiles?.name || pay.agent_name || pay.agentName || '—',
    planAccountNumber: pay.policies?.policy_number || pay.policy_number || pay.planAccountNumber || '—',
  }
}

export function normalizePayout(p) {
  if (!p) return null
  return {
    id: p.id,
    agentId: p.agent_id,
    month: p.month,
    year: p.year,
    policiesCount: p.policies_count,
    grossAmount: Number(p.gross_amount || 0),
    commissionAmount: Number(p.commission_amount ?? p.gross_amount ?? 0),
    mfaAmount: Number(p.mfa_amount || 0),
    cmdAmount: Number(p.cmd_amount || 0),
    lifeBusiness: p.life_business != null ? Number(p.life_business) : null,
    tdsAmount: Number(p.tds_amount || 0),
    adminCharge: Number(p.admin_charge || 0),
    netAmount: Number(p.net_amount || 0),
    status: p.status,
    generatedDate: p.generated_date,
    approvedDate: p.approved_date,
    paidDate: p.paid_date,
    approvedBy: p.approved_by,
  }
}

export function normalizeCommissionLedger(c) {
  if (!c) return null
  const agentName = c.agent?.name || c.profiles?.name || c.agent_name || null
  const agentCode = c.agent?.sponsor_code || c.profiles?.sponsor_code || null
  const originalAgentName = c.original_agent?.name || null
  const originalSponsorCode = c.original_agent?.sponsor_code || null

  return {
    id: c.id,
    agentId: c.agent_id,
    customerId: c.customer_id,
    policyId: c.policy_id,
    paymentId: c.payment_id,
    payoutId: c.payout_id,
    originalAgentId: c.original_agent_id || c.policies?.agent_id || null,
    originalRank: c.original_rank ?? null,
    policyNumber: c.policies?.policy_number || c.policy_number || null,
    customerName: c.customers?.name || c.customer_name || null,
    customerAccount: c.customers?.customer_id || c.customer_account || null,
    agentName,
    agentCode,
    originalAgentName,
    originalSponsorCode,
    sponsorCode: agentCode || originalSponsorCode || c.sponsor_code || null,
    receivingRank: c.receiving_rank,
    receivingRankCode: c.receiving_rank_code,
    planCode: c.plan_code,
    planType: c.plan_type,
    productCode: c.policies?.product_code || null,
    policyYear: c.policy_year,
    installmentNumber: c.installment_number,
    businessAmount: Number(c.business_amount || 0),
    percentage: Number(c.percentage || 0),
    amount: Number(c.amount || 0),
    commissionType: c.commission_type,
    compression: c.compression,
    compressionReason: c.compression_reason,
    compressedFromRanks: c.compressed_from_ranks || [],
    month: c.month,
    year: c.year,
    status: c.status,
    calculationDate: c.calculation_date,
  }
}

export function normalizeMfaRecord(r) {
  if (!r) return null
  const ownBusinessTotal = Number(r.own_business_total ?? r.raw_business_total ?? 0)
  const ownMfaCreditGenerated = Number(r.own_mfa_credit_generated ?? r.total_mfa_credit ?? 0)
  const cascadingMfaCreditReceived = Number(r.cascading_mfa_credit_received ?? 0)
  const totalMfaCredit = Number(r.total_mfa_credit ?? 0)
  const ownMfaCreditApplied = Number(
    r.own_mfa_credit_applied ?? Math.max(0, totalMfaCredit - cascadingMfaCreditReceived)
  )

  return {
    id: r.id,
    agentId: r.agent_id,
    agentName: r.profiles?.name || r.agentName || null,
    sponsorCode: r.profiles?.sponsor_code || r.sponsorCode || null,
    sponsorId: r.profiles?.sponsor_id ?? r.sponsor_id_snapshot ?? r.sponsorId ?? null,
    sponsorIdSnapshot: r.sponsor_id_snapshot ?? r.sponsorIdSnapshot ?? null,
    isLocked: Boolean(r.is_locked ?? r.isLocked ?? false),
    email: r.profiles?.email || r.email || null,
    phone: r.profiles?.phone || r.phone || null,
    currentRank: r.profiles?.rank ?? r.rank_snapshot,
    agentStatusSnapshot: r.agent_status_snapshot ?? r.agentStatusSnapshot ?? null,
    statusSnapshotUncertain: Boolean(r.status_snapshot_uncertain ?? r.statusSnapshotUncertain ?? false),
    agentStatus: (
      Boolean(r.is_locked ?? r.isLocked) && (r.agent_status_snapshot ?? r.agentStatusSnapshot)
        ? (r.agent_status_snapshot ?? r.agentStatusSnapshot)
        : (r.agent_status_snapshot ?? r.agentStatusSnapshot ?? r.profiles?.status ?? r.agentStatus ?? 'active')
    ),
    currentAgentStatus: r.profiles?.status || r.agentStatus || 'active',
    month: Number(r.month),
    year: Number(r.year),
    rankSnapshot: Number(r.rank_snapshot),
    rankCodeSnapshot: r.rank_code_snapshot,
    mfaTarget: Number(r.mfa_target_snapshot || 0),
    mfaReward: Number(r.mfa_reward_snapshot || 0),
    applicable: Number(r.mfa_target_snapshot || 0) > 0 && Number(r.mfa_reward_snapshot || 0) > 0,
    rawBusinessTotal: ownBusinessTotal,
    ownBusinessTotal,
    ownMfaCreditGenerated,
    ownMfaCreditApplied,
    cascadingMfaCreditReceived,
    totalMfaCredit,
    excessCreditPassedUp: Number(r.excess_credit_passed_up ?? 0),
    excessUnallocatedCredit: Number(r.excess_unallocated_credit ?? 0),
    remainingAmount: Number(r.remaining_amount || 0),
    achievementPct: Number(r.achievement_pct || 0),
    isQualified: Boolean(r.is_qualified),
    rewardEarned: Number(r.reward_earned || 0),
    status: r.status || 'in_progress',
    contributionsCount: Number(r.contributions_count || 0),
    cascadingInCount: Number(r.cascading_in_count || 0),
    lastCalculatedAt: r.last_calculated_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function normalizeMfaContribution(c) {
  if (!c) return null
  return {
    id: c.id,
    mfaRecordId: c.mfa_record_id,
    agentId: c.agent_id,
    policyId: c.policy_id,
    paymentId: c.payment_id || c.paymentId || null,
    installmentNumber: Number(c.installment_number ?? c.installmentNumber ?? 1),
    policyNumber: c.policy_number,
    customerId: c.customer_id,
    customerName: c.customer_name || '—',
    planCode: c.plan_code,
    planType: c.plan_type,
    durationYears: Number(c.duration_years || 1),
    businessDate: c.business_date,
    month: Number(c.month),
    year: Number(c.year),
    businessAmount: Number(c.business_amount || 0),
    mfaPercentage: Number(c.mfa_percentage || 0),
    mfaCredit: Number(c.mfa_credit || 0),
    createdAt: c.created_at,
  }
}

export function normalizeMfaCascadingAllocation(a) {
  if (!a) return null
  return {
    id: a.id,
    month: Number(a.month),
    year: Number(a.year),
    policyId: a.policy_id,
    sourceContributionId: a.source_contribution_id || null,
    paymentId: a.payment_id || a.paymentId || null,
    installmentNumber: Number(a.installment_number ?? a.installmentNumber ?? 1),
    policyNumber: a.policy_number,
    businessDate: a.business_date,
    planCode: a.plan_code,
    planType: a.plan_type,
    durationYears: Number(a.duration_years || 1),
    originalBusinessAmount: Number(a.original_business_amount || 0),
    mfaPercentage: Number(a.mfa_percentage || 0),
    originatingMfaCredit: Number(a.originating_mfa_credit || 0),
    originatingAgentId: a.originating_agent_id,
    originatingAgentName: a.originating_agent_name || '—',
    originatingAgentCode: a.originating_agent_code || '—',
    sourceAgentId: a.source_agent_id,
    sourceAgentName: a.source_agent_name || '—',
    sourceAgentCode: a.source_agent_code || '—',
    recipientAgentId: a.recipient_agent_id || null,
    recipientAgentName: a.recipient_agent_name || null,
    recipientAgentCode: a.recipient_agent_code || null,
    recipientMfaRecordId: a.recipient_mfa_record_id || null,
    allocationSequence: Number(a.allocation_sequence || 1),
    allocationType: a.allocation_type,
    incomingCredit: Number(a.incoming_credit || 0),
    appliedAmount: Number(a.applied_amount || 0),
    excessPassedUp: Number(a.excess_passed_up || 0),
    unallocatedAmount: Number(a.unallocated_amount || 0),
    unallocatedReason: a.unallocated_reason || null,
    recipientRankSnapshot: a.recipient_rank_snapshot != null ? Number(a.recipient_rank_snapshot) : null,
    recipientRankCodeSnapshot: a.recipient_rank_code_snapshot || null,
    recipientTargetSnapshot: Number(a.recipient_target_snapshot || 0),
    recipientRewardSnapshot: Number(a.recipient_reward_snapshot || 0),
    reportingSponsorIdSnapshot: a.reporting_sponsor_id_snapshot || null,
    hierarchyPath: Array.isArray(a.hierarchy_path) ? a.hierarchy_path : [],
    batchRunId: a.batch_run_id || null,
    allocatedAt: a.allocated_at || a.created_at,
  }
}

export function normalizeMfaHierarchyIssue(i) {
  if (!i) return null
  return {
    id: i.id,
    month: Number(i.month),
    year: Number(i.year),
    policyId: i.policy_id,
    sourceContributionId: i.source_contribution_id || null,
    installmentNumber: Number(i.installment_number ?? i.installmentNumber ?? 1),
    policyNumber: i.policy_number || '—',
    originatingAgentId: i.originating_agent_id,
    agentId: i.agent_id,
    sponsorId: i.sponsor_id,
    issueType: i.issue_type,
    affectedCredit: Number(i.affected_credit || 0),
    details: i.details || {},
    detectedAt: i.detected_at,
  }
}

export function normalizeCmdRecord(r) {
  if (!r) return null
  const fyStart = Number(r.fy_start_year ?? r.fyStartYear ?? 2026)
  const fyEnd = Number(r.fy_end_year ?? r.fyEndYear ?? fyStart + 1)
  const rawMonthly = Array.isArray(r.monthly_breakdown ?? r.monthlyBreakdown)
    ? (r.monthly_breakdown ?? r.monthlyBreakdown)
    : []

  const monthlyBreakdown = rawMonthly.map((m) => ({
    month: Number(m.month || 0),
    year: Number(m.year || 0),
    label: m.label || '',
    rawTotal: Number(m.raw_total ?? m.rawTotal ?? 0),
    rdCmd: Number(m.rd_cmd ?? m.rdCmd ?? 0),
    fdCmd: Number(m.fd_cmd ?? m.fdCmd ?? 0),
    pensionCmd: Number(m.pension_cmd ?? m.pensionCmd ?? 0),
    totalCmd: Number(m.total_cmd ?? m.totalCmd ?? 0),
    rdInstallmentsCount: Number(m.rd_installments_count ?? m.rdInstallmentsCount ?? 0),
    entriesCount: Number(m.entries_count ?? m.entriesCount ?? 0),
  }))

  return {
    id: r.id || r.record_id || null,
    agentId: r.agent_id || r.agentId,
    agentName: r.agent_name_snapshot || r.agentName || r.profiles?.name || '—',
    sponsorCode: r.sponsor_code_snapshot || r.sponsorCode || r.profiles?.sponsor_code || '—',
    fyStartYear: fyStart,
    fyEndYear: fyEnd,
    fyLabel: r.fy_label || r.fyLabel || `FY ${fyStart}-${String(fyEnd).slice(-2)}`,
    fyDisplayLabel: `FY ${fyStart}–${String(fyEnd).slice(-2)}`,
    fyStartDate: r.fy_start_date || r.fyStartDate || `${fyStart}-04-01`,
    fyEndDate: r.fy_end_date || r.fyEndDate || `${fyEnd}-03-31`,

    rankSnapshot: Number(r.rank_snapshot ?? r.rankSnapshot ?? 1),
    rankCodeSnapshot: r.rank_code_snapshot || r.rankCodeSnapshot || 'AO',
    rankNameSnapshot: r.rank_name_snapshot || r.rankNameSnapshot || 'Administrative Officer',
    agentStatusSnapshot: r.agent_status_snapshot || r.agentStatusSnapshot || 'active',
    cmdTarget: Number(r.cmd_target_snapshot ?? r.cmd_target ?? r.cmdTarget ?? 0),
    cmdReward: Number(r.cmd_reward_snapshot ?? r.cmd_reward ?? r.cmdReward ?? 0),

    rawBusinessTotal: Number(r.raw_business_total ?? r.rawBusinessTotal ?? 0),
    rdRawBusiness: Number(r.rd_raw_business ?? r.rdRawBusiness ?? 0),
    fdRawBusiness: Number(r.fd_raw_business ?? r.fdRawBusiness ?? 0),
    pensionRawBusiness: Number(r.pension_raw_business ?? r.pensionRawBusiness ?? 0),

    totalCmdBusiness: Number(r.total_cmd_business ?? r.totalCmdBusiness ?? 0),
    rdCmdBusiness: Number(r.rd_cmd_business ?? r.rdCmdBusiness ?? 0),
    fdCmdBusiness: Number(r.fd_cmd_business ?? r.fdCmdBusiness ?? 0),
    pensionCmdBusiness: Number(r.pension_cmd_business ?? r.pensionCmdBusiness ?? 0),

    remainingAmount: Number(r.remaining_amount ?? r.remainingAmount ?? 0),
    achievementPct: Number(r.achievement_pct ?? r.achievementPct ?? 0),
    isQualified: Boolean(r.is_qualified ?? r.isQualified),
    rewardEarned: Number(r.reward_earned ?? r.rewardEarned ?? 0),
    status: r.status || 'in_progress',
    awardPayoutStatus: r.award_payout_status || r.awardPayoutStatus || 'pending',

    rdInstallmentsCount: Number(r.rd_installments_count ?? r.rdInstallmentsCount ?? 0),
    contributionsCount: Number(r.contributions_count ?? r.contributionsCount ?? 0),
    monthlyBreakdown,

    isLocked: Boolean(r.is_locked ?? r.isLocked),
    lockedAt: r.locked_at || r.lockedAt || null,
    lockedBy: r.locked_by || r.lockedBy || null,
    achievedAt: r.achieved_at || r.achievedAt || null,
    lastCalculatedAt: r.last_calculated_at || r.lastCalculatedAt || null,
    createdAt: r.created_at || r.createdAt || null,
    updatedAt: r.updated_at || r.updatedAt || null,
  }
}

export function normalizeCmdContribution(c) {
  if (!c) return null
  return {
    id: c.id || c.payment_id,
    cmdRecordId: c.cmd_record_id || c.cmdRecordId || null,
    agentId: c.agent_id || c.agentId,
    fyStartYear: Number(c.fy_start_year ?? c.fyStartYear ?? 2026),
    policyId: c.policy_id || c.policyId,
    paymentId: c.payment_id || c.paymentId || null,
    policyNumber: c.policy_number || c.policyNumber || '—',
    customerId: c.customer_id || c.customerId || null,
    customerName: c.customer_name || c.customerName || '—',
    planCode: c.plan_code || c.planCode || '—',
    planType: String(c.plan_type || c.planType || 'RD').toUpperCase(),
    durationYears: Number(c.duration_years ?? c.durationYears ?? 1),
    installmentNumber: Number(c.installment_number ?? c.installmentNumber ?? 1),
    businessDate: c.business_date || c.businessDate || null,
    month: Number(c.month || 0),
    year: Number(c.year || 0),
    rawBusinessAmount: Number(c.raw_business_amount ?? c.rawBusinessAmount ?? 0),
    weightPercentage: Number(c.weight_percentage ?? c.weightPercentage ?? 100),
    cmdEligibleAmount: Number(c.cmd_eligible_amount ?? c.cmdEligibleAmount ?? 0),
    createdAt: c.created_at || c.createdAt || null,
  }
}
