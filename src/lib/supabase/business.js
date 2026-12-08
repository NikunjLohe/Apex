// ============================================================================
// APEX Supabase Data Access Layer — Business & Team Breakdown Module
// ----------------------------------------------------------------------------
// Always executes via authenticated `supabase` client (anon + user JWT),
// so Postgres `auth.uid()` & `get_downline` hierarchy guards enforce strict
// team/agent isolation on every request.
// ============================================================================
import { supabase } from './client'
import { attachProductCodes } from './policies'

function normalizeEventItem(item) {
  if (!item) return null
  return {
    id: item.id || item.payment_id,
    paymentId: item.payment_id || item.id,
    policyId: item.policy_id,
    agentId: item.agent_id,
    agentName: item.agent_name || item.agentName || '—',
    agentCode: item.agent_code || item.agentCode || '—',
    policyNumber: item.policy_number || '—',
    customerId: item.customer_id || null,
    customerCode: item.customer_code || '—',
    customerName: item.customer_name || '—',
    planCode: item.plan_code || item.category || 'RD',
    category: item.category || 'RD',
    installmentNumber: Number(item.installment_number || 1),
    businessDate: item.business_date || null,
    month: Number(item.month || 0),
    year: Number(item.year || 0),
    creditAmount: Number(item.credit_amount || 0),
    status: item.status || 'completed',
  }
}

export function normalizeAgentBusinessBreakdown(raw) {
  if (!raw) return null
  return {
    agentId: raw.agent_id,
    month: raw.month ?? null,
    year: raw.year ?? null,
    freshMonth: raw.fresh_month ?? null,
    freshYear: raw.fresh_year ?? null,
    currentIstMonth: raw.current_ist_month ?? null,
    currentIstYear: raw.current_ist_year ?? null,
    totalBusiness: Number(raw.total_business || 0),
    rdBusiness: Number(raw.rd_business || 0),
    fdBusiness: Number(raw.fd_business || 0),
    pensionBusiness: Number(raw.pension_business || 0),
    rdPoliciesCount: Number(raw.rd_policies_count || 0),
    rdInstallmentsCount: Number(raw.rd_installments_count || 0),
    fdPoliciesCount: Number(raw.fd_policies_count || 0),
    pensionPoliciesCount: Number(raw.pension_policies_count || 0),
    totalPoliciesCount: Number(raw.total_policies_count || 0),
    freshBusiness: Number(raw.fresh_business || 0),
    freshRdBusiness: Number(raw.fresh_rd_business || 0),
    freshFdBusiness: Number(raw.fresh_fd_business || 0),
    freshPensionBusiness: Number(raw.fresh_pension_business || 0),
    items: (raw.items || []).map(normalizeEventItem).filter(Boolean),
    freshItems: (raw.fresh_items || []).map(normalizeEventItem).filter(Boolean),
  }
}

export function normalizeTeamBusinessBreakdown(raw) {
  if (!raw) return null
  return {
    rootAgentId: raw.root_agent_id,
    month: raw.month ?? null,
    year: raw.year ?? null,
    freshMonth: raw.fresh_month ?? null,
    freshYear: raw.fresh_year ?? null,
    combinedTeamBusiness: Number(raw.combined_team_business || 0),
    personalBusiness: Number(raw.personal_business || 0),
    downlineBusiness: Number(raw.downline_business || 0),
    directTeamBusiness: Number(raw.direct_team_business || 0),
    teamRdBusiness: Number(raw.team_rd_business || 0),
    teamFdBusiness: Number(raw.team_fd_business || 0),
    teamPensionBusiness: Number(raw.team_pension_business || 0),
    freshTeamBusiness: Number(raw.fresh_team_business || 0),
    teamMemberCount: Number(raw.team_member_count || 0),
    agents: (raw.agents || []).map((a) => ({
      agentId: a.agent_id,
      name: a.name || '—',
      sponsorCode: a.sponsor_code || '—',
      rank: Number(a.rank || 1),
      sponsorId: a.sponsor_id || null,
      depth: Number(a.depth || 0),
      isSelf: Boolean(a.is_self),
      status: a.status || 'active',
      rdBusiness: Number(a.rd_business || 0),
      fdBusiness: Number(a.fd_business || 0),
      pensionBusiness: Number(a.pension_business || 0),
      totalBusiness: Number(a.total_business || 0),
      policiesCount: Number(a.policies_count || 0),
      rdInstallmentsCount: Number(a.rd_installments_count || 0),
    })),
    items: (raw.items || []).map(normalizeEventItem).filter(Boolean),
  }
}

/**
 * Fetches period-attributed business breakdown for a single agent
 * (self, permitted downline agent, or any agent as Admin).
 */
export async function getAgentBusinessBreakdown({ agentId = null, month = null, year = null } = {}) {
  const { data, error } = await supabase.rpc('get_agent_business_breakdown', {
    p_agent_id: agentId || null,
    p_month: month ? Number(month) : null,
    p_year: year ? Number(year) : null,
  })
  if (error) throw error
  const result = normalizeAgentBusinessBreakdown(data)
  if (result) {
    result.items = await attachProductCodes(result.items)
    result.freshItems = await attachProductCodes(result.freshItems)
  }
  return result
}

/**
 * Fetches period-attributed team business breakdown (root agent + permitted downline subtree).
 */
export async function getTeamBusinessBreakdown({ rootAgentId = null, month = null, year = null } = {}) {
  const { data, error } = await supabase.rpc('get_team_business_breakdown', {
    p_root_agent_id: rootAgentId || null,
    p_month: month ? Number(month) : null,
    p_year: year ? Number(year) : null,
  })
  if (error) throw error
  const result = normalizeTeamBusinessBreakdown(data)
  if (result) result.items = await attachProductCodes(result.items)
  return result
}
