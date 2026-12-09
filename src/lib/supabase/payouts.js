// ============================================================================
// APEX Supabase Data Access Layer — Payouts Module
// ----------------------------------------------------------------------------
// All payout generation and status transitions execute exclusively via
// transactional, atomic PostgreSQL SECURITY DEFINER RPCs
// (`generate_monthly_payouts` and `update_payout_status_admin`).
// ============================================================================
import { supabase } from './client'
import { normalizePayout } from './normalize'

const client = supabase
const inFlightPayoutOps = new Set()

function assertNotImpersonating(actionLabel) {
  try {
    if (typeof sessionStorage === 'undefined') return
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (session?.active || session?.is_read_only) {
      throw new Error(`READ-ONLY: ${actionLabel} is strictly disabled in View As Agent mode.`)
    }
  } catch (err) {
    if (String(err?.message || '').startsWith('READ-ONLY:')) throw err
  }
}

export async function listPayouts(filters = {}) {
  let query = client.from('payouts').select('*').order('generated_date', { ascending: false })

  if (filters.agentId) query = query.eq('agent_id', filters.agentId)
  if (filters.month) query = query.eq('month', filters.month)
  if (filters.year) query = query.eq('year', filters.year)
  if (filters.status) query = query.eq('status', filters.status)

  const { data, error } = await query
  if (error) throw error
  return (data || []).map(normalizePayout)
}

export async function getPayout(id) {
  const { data, error } = await client
    .from('payouts')
    .select('*')
    .eq('id', id)
    .single()

  if (error) {
    if (error.code === 'PGRST116') return null
    throw error
  }
  return normalizePayout(data)
}

/**
 * listPayoutRewards()
 * MFA / CMD rewards included in one or more payouts (payout_rewards table).
 */
export async function listPayoutRewards(filters = {}) {
  let query = client.from('payout_rewards').select('*').order('created_at', { ascending: true })
  if (filters.payoutId) query = query.eq('payout_id', filters.payoutId)
  if (Array.isArray(filters.payoutIds) && filters.payoutIds.length > 0) query = query.in('payout_id', filters.payoutIds)
  if (filters.agentId) query = query.eq('agent_id', filters.agentId)
  const { data, error } = await query
  if (error) {
    // Table not installed yet (migration 20261209_payouts_with_mfa_cmd.sql) -> no rewards
    if (/payout_rewards/i.test(error.message || '')) return []
    throw error
  }
  return (data || []).map((r) => ({
    id: r.id,
    payoutId: r.payout_id,
    agentId: r.agent_id,
    rewardType: r.reward_type,
    periodLabel: r.period_label,
    periodMonth: r.period_month,
    periodYear: r.period_year,
    rankCode: r.rank_code,
    targetAmount: Number(r.target_amount || 0),
    achievedAmount: Number(r.achieved_amount || 0),
    amount: Number(r.amount || 0),
    createdAt: r.created_at,
  }))
}

/**
 * generateMonthlyPayouts()
 * High-Risk Operation: Monthly payout consolidation via Supabase RPC.
 */
export async function generateMonthlyPayouts(month, year) {
  assertNotImpersonating('Payout generation')

  const { data: { session: authSession } } = await supabase.auth.getSession()
  if (!authSession) {
    throw new Error('Authentication session not found. Please log out and sign in again.')
  }

  // Uses authenticated `supabase` client so the signed-in admin's JWT is sent
  // and `auth.uid()` resolves inside the PostgreSQL RPC.
  const { data, error } = await supabase.rpc('generate_monthly_payouts', {
    p_month: Number(month),
    p_year: Number(year),
  })

  if (error) throw error
  return data
}

/**
 * updatePayoutStatus()
 * Atomic, idempotent Admin-only payout status transition (`generated` -> `approved` -> `paid`)
 * via PostgreSQL `update_payout_status_admin` RPC. Enforces paid-payout immutability,
 * ₹100 minimum payout invariant, and synchronizes linked commission_ledger entries.
 */
export async function updatePayoutStatus(id, status, notes = null) {
  assertNotImpersonating('Payout state updates')

  const cleanId = String(id || '').trim()
  const cleanStatus = String(status || '').trim().toLowerCase()
  if (!cleanId) throw new Error('Payout ID is required.')
  if (cleanStatus !== 'approved' && cleanStatus !== 'paid') {
    throw new Error(`Invalid payout target status: ${status}`)
  }

  const { data: { session: authSession } } = await supabase.auth.getSession()
  if (!authSession) {
    throw new Error('Authentication session not found. Please log out and sign in again.')
  }

  const lockKey = `payout:${cleanId}:${cleanStatus}`
  if (inFlightPayoutOps.has(lockKey)) {
    throw new Error('Payout status update is already in progress. Please wait.')
  }

  inFlightPayoutOps.add(lockKey)
  try {
    const { data, error } = await supabase.rpc('update_payout_status_admin', {
      p_payout_id: cleanId,
      p_next_status: cleanStatus,
      p_notes: notes ? String(notes).trim() : null,
    })

    if (error) {
      throw new Error(error.message || 'Failed to update payout status.')
    }

    if (data?.payout) {
      return normalizePayout(data.payout)
    }
    return data
  } finally {
    inFlightPayoutOps.delete(lockKey)
  }
}
