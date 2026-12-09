// ============================================================================
// APEX Supabase Data Access Layer — Payments Module
// ----------------------------------------------------------------------------
// All financial mutations (`recordPayment`, `recordInstallmentPayment`,
// `reversePayment`) execute strictly through transactional, atomic,
// server-validated PostgreSQL SECURITY DEFINER RPCs (`record_payment_and_commission`
// and `reverse_payment_admin`). No direct browser writes to `payments`,
// `receipts`, or `commission_ledger` are performed.
// ============================================================================
import { supabase } from './client'
import { normalizePayment } from './normalize'

const client = supabase
const inFlightPaymentOps = new Set()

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

async function assertActiveSession() {
  const { data: { session } = {}, error } = await supabase.auth.getSession()
  if (error || !session?.access_token) {
    throw new Error('Authentication session not found or expired. Please sign in again.')
  }
  return session
}

function parseIstDateParts(dateInput) {
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number)
      return {
        year: y,
        month: m,
        day: d,
        isoTimestamp: `${trimmed}T00:00:00.000Z`,
      }
    }
  }
  const dt = dateInput ? new Date(dateInput) : new Date()
  const safeDt = isNaN(dt.getTime()) ? new Date() : dt
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(safeDt)
    const [y, m, d] = formatted.split('-').map(Number)
    if (y && m) {
      return { year: y, month: m, day: d || 1, isoTimestamp: safeDt.toISOString() }
    }
  } catch {
    // Fallback below
  }
  return {
    year: safeDt.getFullYear(),
    month: safeDt.getMonth() + 1,
    day: safeDt.getDate(),
    isoTimestamp: safeDt.toISOString(),
  }
}

export async function listPayments(filters = {}) {
  let query = client
    .from('payments')
    .select('*, customers(name), profiles(name), policies(policy_number)')
    .order('created_at', { ascending: false })

  if (filters.policyId) query = query.eq('policy_id', filters.policyId)
  if (filters.customerId) query = query.eq('customer_id', filters.customerId)
  if (filters.agentId) query = query.eq('agent_id', filters.agentId)
  if (filters.branchId) query = query.eq('branch_id', filters.branchId)
  if (filters.paymentMode && filters.paymentMode !== 'all') query = query.eq('payment_mode', filters.paymentMode)
  if (filters.fromDate) query = query.gte('paid_date', filters.fromDate)
  if (filters.toDate) query = query.lte('paid_date', filters.toDate)

  const { data, error } = await query
  if (error) {
    let fallback = client.from('payments').select('*').order('created_at', { ascending: false })
    if (filters.policyId) fallback = fallback.eq('policy_id', filters.policyId)
    if (filters.customerId) fallback = fallback.eq('customer_id', filters.customerId)
    if (filters.agentId) fallback = fallback.eq('agent_id', filters.agentId)
    if (filters.branchId) fallback = fallback.eq('branch_id', filters.branchId)
    if (filters.paymentMode && filters.paymentMode !== 'all') fallback = fallback.eq('payment_mode', filters.paymentMode)
    const { data: rawData, error: rawErr } = await fallback
    if (rawErr) throw error
    return (rawData || []).map(normalizePayment)
  }
  return (data || []).map(normalizePayment)
}

export async function getPayment(id) {
  const { data, error } = await client
    .from('payments')
    .select('*')
    .eq('id', id)
    .single()

  if (error) {
    if (error.code === 'PGRST116') return null
    throw error
  }
  return normalizePayment(data)
}

/**
 * recordPayment()
 * High-Risk Operation: Atomic payment, receipt, policy progress, and multi-year
 * commission generation via PostgreSQL `record_payment_and_commission` RPC.
 * Policy ownership, agent attribution, and amount are validated strictly server-side.
 */
export async function recordPayment(payload) {
  assertNotImpersonating('Payment creation')
  await assertActiveSession()

  const policyId = payload.p_policy_id || payload.policyId || payload.planId
  const amount = Number(payload.p_amount ?? payload.amount)
  if (!policyId) throw new Error('Policy ID is required.')
  if (isNaN(amount) || amount <= 0) throw new Error('Payment amount must be greater than zero.')

  const lockKey = `pay:${policyId}`
  if (inFlightPaymentOps.has(lockKey)) {
    throw new Error('A payment submission for this policy is already in progress. Please wait.')
  }

  const paidDateParts = parseIstDateParts(payload.p_paid_date || payload.paidDate)
  const rpcParams = {
    p_policy_id: policyId,
    p_amount: amount,
    p_payment_mode: String(payload.p_payment_mode || payload.paymentMode || 'cash').trim().toLowerCase(),
    p_transaction_ref: payload.p_transaction_ref ?? payload.transactionRef ?? payload.transactionId ?? null,
    p_cheque_number: payload.p_cheque_number ?? payload.chequeNumber ?? null,
    p_bank_name: payload.p_bank_name ?? payload.bankName ?? null,
    p_notes: payload.p_notes ?? payload.notes ?? payload.remarks ?? null,
    p_paid_date: payload.p_paid_date || paidDateParts.isoTimestamp,
  }

  inFlightPaymentOps.add(lockKey)
  try {
    const { data, error } = await supabase.rpc('record_payment_and_commission', rpcParams)
    if (error) {
      throw new Error(error.message || 'Payment mutation failed')
    }

    if (data && data.success === false) {
      throw new Error(data.error || 'Payment recording failed')
    }

    return {
      success: true,
      paymentId: data?.payment_id,
      receiptId: data?.receipt_id,
      receiptNumber: data?.receipt_number,
      installmentNumber: Number(data?.installment_number || 1),
      activePolicyYear: Number(data?.active_policy_year || 1),
      amount: Number(data?.amount ?? amount),
      totalPaid: Number(data?.total_paid ?? amount),
      isMatured: Boolean(data?.is_matured),
      remainingInstallments: Number(data?.remaining_installments ?? 0),
      commissionsGenerated: Number(data?.commissions_generated || 0),
    }
  } finally {
    inFlightPaymentOps.delete(lockKey)
  }
}

/**
 * recordInstallmentPayment()
 * High-Precision RD Monthly Installment Collection:
 * Delegates atomically to PostgreSQL `record_payment_and_commission` RPC so
 * ownership, installment sequence, exact policy amount, duplicate blocking,
 * receipt creation, policy maturity, and multi-year upline commission generation
 * are enforced server-side under strict RLS.
 */
export async function recordInstallmentPayment(payload) {
  assertNotImpersonating('Payment creation')

  const policyId = payload.policyId || payload.policy_id || payload.planId
  const amount = Number(payload.amount ?? payload.installmentAmount)
  if (!policyId) throw new Error('Policy ID is required.')
  if (isNaN(amount) || amount <= 0) throw new Error('Valid installment amount is required.')

  const result = await recordPayment({
    policyId,
    amount,
    paymentMode: (payload.paymentMode || 'cash').toLowerCase(),
    transactionRef: payload.transactionRef || payload.transactionId || null,
    chequeNumber: payload.chequeNumber || null,
    bankName: payload.bankName || null,
    notes: payload.notes || payload.remarks || null,
    paidDate: payload.paidDate,
  })

  return {
    success: true,
    paymentId: result.paymentId,
    receiptId: result.receiptId,
    receiptNumber: result.receiptNumber,
    installmentNumber: result.installmentNumber,
    activePolicyYear: result.activePolicyYear,
    commissionsGenerated: result.commissionsGenerated,
    isMatured: result.isMatured,
    totalPaid: result.totalPaid,
    remainingInstallments: result.remainingInstallments,
  }
}

/**
 * reversePayment()
 * Reverses a completed payment atomically via Admin-only PostgreSQL RPC
 * `reverse_payment_admin`, preserving audit history, preventing duplicate
 * reversals, and blocking reversal when commissions are already allocated/paid.
 */
export async function reversePayment(paymentId, reason = 'Administrative Reversal') {
  assertNotImpersonating('Payment reversal')
  await assertActiveSession()

  const cleanPaymentId = String(paymentId || '').trim()
  const cleanReason = String(reason || '').trim()
  if (!cleanPaymentId) throw new Error('Payment ID is required.')
  if (cleanReason.length < 3) throw new Error('Reversal reason is mandatory (at least 3 characters).')

  const lockKey = `rev:${cleanPaymentId}`
  if (inFlightPaymentOps.has(lockKey)) {
    throw new Error('Payment reversal is already in progress. Please wait.')
  }

  inFlightPaymentOps.add(lockKey)
  try {
    const { data, error } = await supabase.rpc('reverse_payment_admin', {
      p_payment_id: cleanPaymentId,
      p_reason: cleanReason,
    })

    if (error) {
      throw new Error(error.message || 'Payment reversal failed.')
    }

    return {
      success: true,
      reversedPaymentId: data?.reversed_payment_id || cleanPaymentId,
      policyId: data?.policy_id || null,
      paidInstallments: data?.paid_installments ?? null,
      totalPaid: data?.total_paid ?? null,
      deletedCommissions: Number(data?.deleted_commissions || 0),
    }
  } finally {
    inFlightPaymentOps.delete(lockKey)
  }
}


/**
 * correctPolicyPayments()
 * Admin-only: brings every completed payment of a policy to the policy's
 * current amount via `correct_policy_payments_admin`. Commission not yet in a
 * payout is recalculated; commission already in a payout gets a top-up row.
 */
export async function correctPolicyPayments(policyId, reason = 'Policy amount corrected') {
  assertNotImpersonating('Payment correction')
  await assertActiveSession()

  const cleanPolicyId = String(policyId || '').trim()
  if (!cleanPolicyId) throw new Error('Policy ID is required.')

  const { data, error } = await supabase.rpc('correct_policy_payments_admin', {
    p_policy_id: cleanPolicyId,
    p_reason: String(reason || '').trim() || 'Policy amount corrected',
  })

  if (error) {
    if (/correct_policy_payments_admin/i.test(error.message || '') && /function|schema cache/i.test(error.message || '')) {
      throw new Error('Payment correction is not installed yet: run migration 20261209_payment_amount_correction.sql in Supabase.')
    }
    throw new Error(error.message || 'Payment correction failed.')
  }

  return {
    paymentsCorrected: Number(data?.payments_corrected || 0),
    recalculatedRows: Number(data?.commission_rows_recalculated || 0),
    topupRows: Number(data?.commission_topup_rows || 0),
    expectedAmount: Number(data?.expected_amount || 0),
    details: data?.details || [],
  }
}
