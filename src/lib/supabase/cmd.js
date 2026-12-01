// ============================================================================
// APEX Supabase Data Access Layer — Annual CMD Awards Module (Indian FY)
// ----------------------------------------------------------------------------
// Uses authenticated `supabase` client so PostgreSQL RLS & SECURITY DEFINER
// guards enforce strict agent isolation and Admin authorization.
// Never auto-syncs closed past FYs, future FYs, or View As Agent sessions.
// ============================================================================
import { supabase, adminSupabase } from './client'
import { normalizeCmdRecord, normalizeCmdContribution } from './normalize'
import {
  getCurrentIstFinancialYear,
  isClosedCmdFinancialYear,
  isFutureCmdFinancialYear,
  calculateAgentCmdForFinancialYear,
  calculateAdminCmdBatch,
  summarizeCmdBatch,
  buildCmdMonthlyBreakdown,
} from '../cmd'
import { listProfiles } from './profiles'
import { listPolicies } from './policies'
import { listPayments } from './payments'

function isReadOnlyImpersonation() {
  try {
    if (typeof sessionStorage === 'undefined') return false
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    return Boolean(session?.active || session?.is_read_only)
  } catch {
    return false
  }
}

function isMissingCmdSchemaError(err) {
  const msg = String(err?.message || err?.details || '').toLowerCase()
  const code = String(err?.code || '')
  return (
    code === '42P01' ||
    code === '42883' ||
    code === '42703' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    msg.includes('agent_cmd_records') ||
    msg.includes('agent_cmd_contributions') ||
    msg.includes('sync_cmd_financial_year') ||
    msg.includes('compute_agent_cmd_breakdown') ||
    msg.includes('could not find the')
  )
}

/**
 * Sync open financial year CMD records via Postgres RPC.
 * Non-admin agents can only sync their own open FY inside the RPC.
 * Closed past FYs and future FYs are strictly skipped client & server side.
 */
export async function syncCmdFinancialYear(fyStartYear) {
  if (isReadOnlyImpersonation()) {
    return { success: false, backendReady: true, readOnlySkipped: true }
  }
  const curFy = getCurrentIstFinancialYear().fyStartYear
  const fy = Number(fyStartYear) || curFy
  if (isClosedCmdFinancialYear(fy)) {
    return {
      success: false,
      backendReady: true,
      locked: true,
      readOnlySkipped: true,
      reason: 'closed_fy_locked',
      fyStartYear: fy,
    }
  }
  if (isFutureCmdFinancialYear(fy)) {
    return {
      success: false,
      backendReady: true,
      futureFy: true,
      readOnlySkipped: true,
      reason: 'future_fy_not_started',
      fyStartYear: fy,
    }
  }

  const { data, error } = await supabase.rpc('sync_cmd_financial_year', {
    p_fy_start_year: fy,
  })
  if (error) {
    if (isMissingCmdSchemaError(error)) {
      return { success: false, backendReady: false, reason: error.message }
    }
    throw error
  }
  return {
    ...(data || { success: true }),
    backendReady: true,
  }
}

/**
 * Read-only SQL computation for any FY (returns locked snapshot verbatim when sealed,
 * or live computed FY breakdown without side effects).
 */
export async function computeAgentCmdBreakdown({ agentId = null, fyStartYear = null } = {}) {
  const curFy = getCurrentIstFinancialYear().fyStartYear
  const fy = Number(fyStartYear) || curFy
  const impersonating = isReadOnlyImpersonation()
  const rpcClient = impersonating ? (adminSupabase || supabase) : supabase

  const { data, error } = await rpcClient.rpc('compute_agent_cmd_breakdown', {
    p_agent_id: agentId || null,
    p_fy_start_year: fy,
  })
  if (error) throw error
  if (!data) return null

  return {
    record: normalizeCmdRecord(data),
    contributions: (data.items || []).map(normalizeCmdContribution).filter(Boolean),
    source: data.source || 'live_compute',
  }
}

/**
 * Fetch an agent's CMD Annual Award record for the selected FY, all historical FY records,
 * and itemized contributions (RD installments + FD/Pension deposits) for that FY.
 */
export async function getAgentCmdDashboardData({ agentProfile, fyStartYear, autoSync = true } = {}) {
  const curFy = getCurrentIstFinancialYear().fyStartYear
  const targetFy = Number(fyStartYear) || curFy
  const closedFy = isClosedCmdFinancialYear(targetFy)
  const futureFy = isFutureCmdFinancialYear(targetFy)
  const agentId = agentProfile?.id || agentProfile?.uid

  if (!agentId) {
    return {
      backendReady: true,
      fyStartYear: targetFy,
      isClosedFy: closedFy,
      isFutureFy: futureFy,
      periodLocked: closedFy,
      currentRecord: null,
      contributions: [],
      history: [],
    }
  }

  try {
    const impersonating = isReadOnlyImpersonation()
    if (autoSync && !impersonating && !closedFy && !futureFy) {
      await syncCmdFinancialYear(targetFy)
    }

    const readClient = impersonating ? (adminSupabase || supabase) : supabase

    const [recordsRes, contribRes] = await Promise.all([
      readClient
        .from('agent_cmd_records')
        .select('*')
        .eq('agent_id', agentId)
        .order('fy_start_year', { ascending: false }),
      readClient
        .from('agent_cmd_contributions')
        .select('*')
        .eq('agent_id', agentId)
        .eq('fy_start_year', targetFy)
        .order('business_date', { ascending: false })
        .order('installment_number', { ascending: false }),
    ])

    if (recordsRes.error) throw recordsRes.error
    if (contribRes.error) throw contribRes.error

    const history = (recordsRes.data || []).map(normalizeCmdRecord)
    let currentRecord = history.find((r) => r.fyStartYear === targetFy) || null
    let contributions = (contribRes.data || []).map(normalizeCmdContribution)

    // For historical/closed or future FYs without a persisted row, fetch read-only SQL breakdown (no DB writes!)
    if (!currentRecord) {
      try {
        const preview = await computeAgentCmdBreakdown({ agentId, fyStartYear: targetFy })
        if (preview?.record) {
          currentRecord = preview.record
          contributions = preview.contributions || []
        }
      } catch {
        // Fallback handled below
      }
    }

    if (currentRecord && (!currentRecord.monthlyBreakdown || currentRecord.monthlyBreakdown.length === 0)) {
      currentRecord = {
        ...currentRecord,
        monthlyBreakdown: buildCmdMonthlyBreakdown(targetFy, contributions),
      }
    }

    return {
      backendReady: true,
      fyStartYear: targetFy,
      isClosedFy: closedFy,
      isFutureFy: futureFy,
      periodLocked: Boolean(currentRecord?.isLocked || closedFy),
      currentRecord,
      contributions,
      history,
    }
  } catch (err) {
    if (!isMissingCmdSchemaError(err)) throw err

    // Graceful read-only JS mirror fallback before SQL migration is applied
    const [policies, payments] = await Promise.all([
      listPolicies({ agentId }).catch(() => []),
      listPayments({ agentId }).catch(() => []),
    ])
    const computed = calculateAgentCmdForFinancialYear({
      agent: agentProfile,
      policies,
      payments,
      fyStartYear: targetFy,
    })

    return {
      backendReady: false,
      fyStartYear: targetFy,
      isClosedFy: closedFy,
      isFutureFy: futureFy,
      periodLocked: closedFy,
      currentRecord: computed.record,
      contributions: computed.contributions,
      history: computed.record ? [computed.record] : [],
    }
  }
}

/**
 * Admin: list all field agents' CMD Annual Award records & contributions for a selected FY.
 */
export async function listAdminCmdFinancialYear({ fyStartYear, autoSync = true } = {}) {
  const curFy = getCurrentIstFinancialYear().fyStartYear
  const targetFy = Number(fyStartYear) || curFy
  const closedFy = isClosedCmdFinancialYear(targetFy)
  const futureFy = isFutureCmdFinancialYear(targetFy)
  const impersonating = isReadOnlyImpersonation()

  try {
    if (autoSync && !impersonating && !closedFy && !futureFy) {
      await syncCmdFinancialYear(targetFy)
    }

    const [recordsRes, contribRes, profiles] = await Promise.all([
      supabase
        .from('agent_cmd_records')
        .select('*')
        .eq('fy_start_year', targetFy)
        .order('total_cmd_business', { ascending: false }),
      supabase
        .from('agent_cmd_contributions')
        .select('*')
        .eq('fy_start_year', targetFy)
        .order('business_date', { ascending: false })
        .order('installment_number', { ascending: false }),
      listProfiles().catch(() => []),
    ])

    if (recordsRes.error) throw recordsRes.error
    if (contribRes.error) throw contribRes.error

    const profMap = new Map((profiles || []).map((p) => [p.id, p]))
    const rawContribs = (contribRes.data || []).map(normalizeCmdContribution)
    const contribByAgent = {}
    rawContribs.forEach((c) => {
      if (!c?.agentId) return
      if (!contribByAgent[c.agentId]) contribByAgent[c.agentId] = []
      contribByAgent[c.agentId].push(c)
    })

    const records = (recordsRes.data || []).map((row) => {
      const rec = normalizeCmdRecord(row)
      const prof = profMap.get(rec.agentId)
      const agContribs = contribByAgent[rec.agentId] || []
      return {
        ...rec,
        agentName: rec.agentName !== '—' ? rec.agentName : (prof?.name || '—'),
        sponsorCode: rec.sponsorCode !== '—' ? rec.sponsorCode : (prof?.sponsorCode || '—'),
        currentRank: Number(prof?.rank || rec.rankSnapshot || 1),
        currentStatus: prof?.status || rec.agentStatusSnapshot || 'active',
        monthlyBreakdown:
          rec.monthlyBreakdown && rec.monthlyBreakdown.length > 0
            ? rec.monthlyBreakdown
            : buildCmdMonthlyBreakdown(targetFy, agContribs),
      }
    })

    const anyLocked = records.some((r) => r.isLocked)
    const summary = summarizeCmdBatch(records)

    return {
      backendReady: true,
      fyStartYear: targetFy,
      isClosedFy: closedFy,
      isFutureFy: futureFy,
      periodLocked: Boolean(closedFy || anyLocked),
      records,
      contribByAgent,
      profiles: profiles || [],
      ...summary,
    }
  } catch (err) {
    if (!isMissingCmdSchemaError(err)) throw err

    const [profiles, policies, payments] = await Promise.all([
      listProfiles().catch(() => []),
      listPolicies().catch(() => []),
      listPayments().catch(() => []),
    ])
    const batch = calculateAdminCmdBatch({
      profiles,
      policies,
      payments,
      fyStartYear: targetFy,
    })
    return {
      backendReady: false,
      fyStartYear: targetFy,
      isClosedFy: closedFy,
      isFutureFy: futureFy,
      periodLocked: closedFy,
      records: batch.records,
      contribByAgent: batch.contribByAgent,
      profiles,
      ...batch.summary,
    }
  }
}

/**
 * Admin: fetch an agent's complete multi-year CMD history (read-only).
 */
export async function getAgentCmdHistoryAdmin(agentId) {
  if (!agentId) return []
  try {
    const { data, error } = await supabase
      .from('agent_cmd_records')
      .select('*')
      .eq('agent_id', agentId)
      .order('fy_start_year', { ascending: false })
    if (error) throw error
    return (data || []).map(normalizeCmdRecord)
  } catch (err) {
    if (isMissingCmdSchemaError(err)) return []
    throw err
  }
}

/**
 * Admin-only: finalize and permanently lock a CMD financial year (`is_locked = true`).
 */
export async function finalizeCmdFinancialYear(fyStartYear) {
  if (isReadOnlyImpersonation()) {
    throw new Error('READ-ONLY: Finalizing CMD financial years is disabled in View As Agent mode.')
  }
  const { data, error } = await supabase.rpc('finalize_cmd_financial_year', {
    p_fy_start_year: Number(fyStartYear),
  })
  if (error) throw error
  return data
}

/**
 * Admin-only: advance qualified CMD award payout status (`eligible` -> `approved` -> `paid`).
 */
export async function updateCmdAwardPayoutStatus(recordId, payoutStatus) {
  if (isReadOnlyImpersonation()) {
    throw new Error('READ-ONLY: Updating CMD award status is disabled in View As Agent mode.')
  }
  const { data, error } = await supabase.rpc('update_cmd_award_payout_status', {
    p_record_id: recordId,
    p_payout_status: payoutStatus,
  })
  if (error) throw error
  return data
}
