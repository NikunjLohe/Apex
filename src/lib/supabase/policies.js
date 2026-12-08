// ============================================================================
// APEX Supabase Data Access Layer — Policies Module
// ============================================================================
import { supabase } from './client'
import { normalizePolicy } from './normalize'

const client = supabase

export async function getPolicy(id) {
  let query = client
    .from('policies')
    .select('*, customers(name, customer_id), profiles(name, sponsor_code, rank, phone)')

  if (id.includes('-') && id.length === 36) {
    query = query.eq('id', id)
  } else {
    query = query.eq('policy_number', id)
  }

  const { data, error } = await query.maybeSingle()

  if (error) {
    // Fallback without joins
    const fallback = client.from('policies').select('*')
    const fbRes = id.includes('-') && id.length === 36 ? await fallback.eq('id', id).maybeSingle() : await fallback.eq('policy_number', id).maybeSingle()
    if (fbRes.error) throw error
    return normalizePolicy(fbRes.data)
  }
  return normalizePolicy(data)
}

export async function listPolicies(filters = {}) {
  let query = client
    .from('policies')
    .select('*, customers(name, customer_id), profiles(name)')
    .order('created_at', { ascending: false })

  if (filters.agentId) query = query.eq('agent_id', filters.agentId)
  if (filters.customerId) query = query.eq('customer_id', filters.customerId)
  if (filters.status) query = query.eq('status', filters.status)
  if (filters.planType) query = query.eq('plan_type', filters.planType)
  if (filters.overdueBefore) query = query.lt('next_due_date', filters.overdueBefore)
  if (filters.maturingBefore) query = query.lte('maturity_date', filters.maturingBefore)
  if (filters.maturingAfter) query = query.gte('maturity_date', filters.maturingAfter)

  const { data, error } = await query
  if (error) {
    let fallback = client.from('policies').select('*').order('created_at', { ascending: false })
    if (filters.agentId) fallback = fallback.eq('agent_id', filters.agentId)
    if (filters.customerId) fallback = fallback.eq('customer_id', filters.customerId)
    if (filters.status) fallback = fallback.eq('status', filters.status)
    if (filters.planType) fallback = fallback.eq('plan_type', filters.planType)
    const { data: rawData, error: rawErr } = await fallback
    if (rawErr) throw error
    return (rawData || []).map(normalizePolicy)
  }
  return (data || []).map(normalizePolicy)
}

export async function createPolicy(payload) {
  const insertData = {
    policy_number: payload.policyNumber || payload.planAccountNumber,
    customer_id: payload.customerId,
    agent_id: payload.agentId,
    plan_code: payload.planCode || payload.type,
    plan_type: payload.planType,
    policy_year: payload.policyYear,
    monthly_amount: payload.installmentAmount || payload.monthlyAmount || 0,
    fd_amount: payload.fdAmount || 0,
    total_installments: payload.totalInstallments || 1,
    paid_installments: payload.paidInstallments || 0,
    total_paid: payload.totalPaid || 0,
    status: payload.status || 'active',
    start_date: payload.startDate || new Date().toISOString(),
    maturity_date: payload.maturityDate || null,
    next_due_date: payload.nextDueDate || null,
  }

  if (payload.productCode) insertData.product_code = String(payload.productCode).toUpperCase()

  let { data, error } = await supabase
    .from('policies')
    .insert([insertData])
    .select()

  // If the product_code column has not been migrated yet, save the policy without it
  // (the product then displays as the category default until the migration runs).
  if (error && insertData.product_code && /product_code/i.test(`${error.message || ''} ${error.details || ''}`) && /column|schema cache/i.test(error.message || '')) {
    if (!['JJMWP', 'JJSD', 'JJGLMP'].includes(insertData.product_code)) {
      throw new Error(`${insertData.product_code} cannot be saved yet: the database migration 20261208_jj_product_codes.sql has not been run.`)
    }
    console.warn('[policies] product_code column missing; run migration 20261208_jj_product_codes.sql. Saving without product.')
    delete insertData.product_code
    ;({ data, error } = await supabase.from('policies').insert([insertData]).select())
  }

  if (error) throw error
  return data && data.length > 0 ? normalizePolicy(data[0]) : null
}

export async function updatePolicy(id, updates) {
  const patch = {}
  if (updates.paidInstallments !== undefined) patch.paid_installments = updates.paidInstallments
  if (updates.totalPaid !== undefined) patch.total_paid = updates.totalPaid
  if (updates.nextDueDate !== undefined) patch.next_due_date = updates.nextDueDate
  if (updates.status !== undefined) patch.status = updates.status
  if (updates.monthlyAmount !== undefined) patch.monthly_amount = updates.monthlyAmount
  if (updates.fdAmount !== undefined) patch.fd_amount = updates.fdAmount
  if (updates.maturityDate !== undefined) patch.maturity_date = updates.maturityDate

  const { data, error } = await client
    .from('policies')
    .update(patch)
    .eq('id', id)
    .select()

  if (error) throw error
  return data && data.length > 0 ? normalizePolicy(data[0]) : null
}


/**
 * Attach the JJ product code (policies.product_code) to ledger-style records
 * (commission ledger, MFA / CMD contributions) that only carry a policyId.
 * Display-only: on any failure the records are returned unchanged and the UI
 * falls back to the category default product name.
 */
export async function attachProductCodes(records = []) {
  const list = Array.isArray(records) ? records : []
  const ids = [...new Set(list.map((r) => r?.policyId).filter(Boolean))]
  if (ids.length === 0) return list
  try {
    const map = new Map()
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await client
        .from('policies')
        .select('id, product_code')
        .in('id', ids.slice(i, i + 200))
      if (error) throw error
      ;(data || []).forEach((p) => { if (p.product_code) map.set(p.id, p.product_code) })
    }
    if (map.size === 0) return list
    return list.map((r) => (r && !r.productCode && map.has(r.policyId) ? { ...r, productCode: map.get(r.policyId) } : r))
  } catch (err) {
    console.warn('[policies] Could not load product codes:', err?.message || err)
    return list
  }
}
