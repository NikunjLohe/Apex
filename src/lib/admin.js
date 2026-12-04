// ============================================================================
// Admin operations: member + branch management (Supabase Backend)
// ----------------------------------------------------------------------------
// Privileged Auth/Profile operations (`createMember`, `changeMemberEmail`,
// `deleteMember`) execute exclusively inside authenticated server-side Supabase
// Edge Functions (`create-member`, `update-member-email`, and `delete-member`).
// The frontend never holds or uses any Supabase service-role credentials.
// ============================================================================
import { supabase } from './supabase/client'
import { updateProfile } from './supabase/profiles'
import { createBranch as sbCreateBranch, updateBranch as sbUpdateBranch } from './supabase/masterData'

const inFlightRequests = new Map()

function generateClientRequestId(prefix = 'req') {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID()}`
    }
  } catch {
    // Fallback below
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function assertNotImpersonating(actionLabel) {
  try {
    if (typeof sessionStorage === 'undefined') return
    const sess = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (sess?.active || sess?.is_read_only) {
      throw new Error(`READ-ONLY: ${actionLabel} is disabled in View As Agent mode.`)
    }
  } catch (err) {
    if (String(err?.message || '').startsWith('READ-ONLY:')) throw err
  }
}

async function getVerifiedAccessToken() {
  const { data: sessionData, error: sessionErr } = await supabase.auth.getSession()
  if (sessionErr) {
    throw new Error('Unable to verify your authentication session. Please sign in again.')
  }

  let session = sessionData?.session || null
  if (!session?.access_token) {
    throw new Error('Your session has expired or you are not signed in. Please sign in again.')
  }

  // Proactively refresh if token is expired or within 15 seconds of expiring
  const nowSec = Math.floor(Date.now() / 1000)
  if (session.expires_at && session.expires_at <= nowSec + 15) {
    const { data: refreshed, error: refreshErr } = await supabase.auth.refreshSession()
    if (refreshErr || !refreshed?.session?.access_token) {
      throw new Error('Your session has expired. Please sign in again.')
    }
    session = refreshed.session
  }

  return session.access_token
}

async function extractEdgeFunctionError(error, fallbackMessage) {
  let status = null
  let serverMessage = null

  try {
    const ctx = error?.context
    if (ctx) {
      if (typeof ctx.status === 'number') status = ctx.status
      if (typeof ctx.clone === 'function') {
        const cloned = ctx.clone()
        const body = await cloned.json().catch(() => null)
        if (body && typeof body.error === 'string' && body.error.trim()) {
          serverMessage = body.error.trim()
        }
      } else if (typeof ctx.json === 'function') {
        const body = await ctx.json().catch(() => null)
        if (body && typeof body.error === 'string' && body.error.trim()) {
          serverMessage = body.error.trim()
        }
      }
    }
  } catch {
    // Ignore body parse errors and fall back cleanly
  }

  if (status === 401) {
    return new Error(serverMessage || 'Your session has expired. Please sign in again.')
  }

  if (serverMessage) {
    return new Error(serverMessage)
  }

  const rawMsg = String(error?.message || '')
  if (/failed to send a request to the edge function|fetch/i.test(rawMsg)) {
    return new Error(
      'Unable to reach the secure APEX backend service. Please check your connection or verify the Edge Function is deployed.'
    )
  }

  return new Error(rawMsg || fallbackMessage)
}

async function invokePrivilegedFunction(functionName, body, { idempotencyKey, fallbackError }) {
  const accessToken = await getVerifiedAccessToken()

  const { data, error } = await supabase.functions.invoke(functionName, {
    body: {
      ...body,
      clientRequestId: idempotencyKey,
    },
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-idempotency-key': idempotencyKey,
    },
  })

  if (error) {
    throw await extractEdgeFunctionError(error, fallbackError)
  }

  if (data?.error) {
    throw new Error(data.error)
  }

  return data
}

/**
 * Generate the next concurrency-safe, unique, 5-digit zero-padded JJ Agent ID
 * centrally at the PostgreSQL database level (JJ00001, JJ00002, JJ00003, ...).
 *
 * Uses the database sequence RPC `get_next_jj_agent_code` exclusively — no
 * frontend counters or race-prone client-side scans. Existing KB/SM/APEX IDs
 * remain completely untouched and backward-compatible.
 */
export async function getNextAgentCode() {
  const { data: rpcCode, error: rpcErr } = await supabase.rpc('get_next_jj_agent_code')
  if (!rpcErr && typeof rpcCode === 'string' && rpcCode.trim()) {
    return rpcCode.trim().toUpperCase()
  }

  // Fallback to generic DB sequence RPC (`get_next_agent_code` delegates to `get_next_jj_agent_code`)
  const { data: fallbackCode, error: fallbackErr } = await supabase.rpc('get_next_agent_code')
  if (!fallbackErr && typeof fallbackCode === 'string' && fallbackCode.trim()) {
    const clean = fallbackCode.trim().toUpperCase()
    if (/^JJ\d{5,}$/.test(clean)) {
      return clean
    }
  }

  throw new Error(
    `Centralized JJ Agent ID generator unavailable (${rpcErr?.message || fallbackErr?.message || 'apply migration 20261203_jj_agent_id_sequence.sql'}).`
  )
}

/**
 * Create a member via the authenticated server-side `create-member` Edge Function.
 * Enforces server-side authorization, uniqueness checks (PAN, phone, email, Agent ID),
 * PostgreSQL JJ00001+ allocation, Auth/Profile atomic rollback, and audit logging.
 */
export async function createMember(form, tempPassword) {
  assertNotImpersonating('Member creation')

  const cleanForm = { ...(form || {}) }
  const cleanName = String(cleanForm.name || '').trim()
  const cleanPassword = String(tempPassword || '').trim()
  const rankNum = Number(cleanForm.rank) || 1

  if (!cleanName) {
    throw new Error('Member full name is required.')
  }

  if (cleanPassword.length < 6) {
    throw new Error('Temporary password must be at least 6 characters.')
  }

  const dedupeFingerprint = [
    'create-member',
    cleanName.toLowerCase(),
    String(cleanForm.phone || '').trim(),
    String(cleanForm.email || '').trim().toLowerCase(),
    String(cleanForm.sponsorCode || '').trim().toUpperCase(),
  ].join('|')

  if (inFlightRequests.has(dedupeFingerprint)) {
    throw new Error('Member creation is already in progress. Please wait.')
  }

  const idempotencyKey = generateClientRequestId('cm')
  const payload = {
    name: cleanName,
    email: String(cleanForm.email || '').trim().toLowerCase() || undefined,
    phone: String(cleanForm.phone || '').trim() || undefined,
    rank: rankNum,
    branchId: cleanForm.branchId || null,
    isSuperAdmin: Boolean(cleanForm.isSuperAdmin),
    status: cleanForm.status || 'active',
    referredBy: cleanForm.referredBy || null,
    sponsorCode: String(cleanForm.sponsorCode || '').trim().toUpperCase() || undefined,
    panNumber: String(cleanForm.panNumber || '').trim().toUpperCase() || undefined,
    tempPassword: cleanPassword,
  }

  const requestPromise = invokePrivilegedFunction('create-member', payload, {
    idempotencyKey,
    fallbackError: 'Could not create member account.',
  })

  inFlightRequests.set(dedupeFingerprint, requestPromise)
  try {
    const result = await requestPromise
    if (!result?.uid || !result?.sponsorCode) {
      throw new Error('Unexpected response from member provisioning service.')
    }
    return {
      uid: result.uid,
      sponsorCode: result.sponsorCode,
      email: result.email,
    }
  } finally {
    inFlightRequests.delete(dedupeFingerprint)
  }
}

export async function updateMember(uid, data) {
  assertNotImpersonating('Member profile updates')
  const cleanData = { ...(data || {}) }
  delete cleanData.email
  delete cleanData.sponsorCode
  delete cleanData.password
  delete cleanData.sponsorCodeInput

  if ('branchId' in cleanData) {
    cleanData.branchId =
      cleanData.branchId && String(cleanData.branchId).trim()
        ? String(cleanData.branchId).trim()
        : null
  }
  if ('referredBy' in cleanData) {
    cleanData.referredBy =
      cleanData.referredBy && String(cleanData.referredBy).trim()
        ? String(cleanData.referredBy).trim()
        : null
  }
  if ('sponsorId' in cleanData) {
    cleanData.sponsorId =
      cleanData.sponsorId && String(cleanData.sponsorId).trim()
        ? String(cleanData.sponsorId).trim()
        : null
  }

  return updateProfile(uid, cleanData)
}

/**
 * Permanently delete a member's Auth + Profile account via the authenticated
 * server-side `delete-member` Edge Function (strictly Super Admin ONLY).
 * Blocks deletion when linked downline, customers, policies, payments,
 * commissions, payouts, or historical/locked MFA/CMD records exist.
 */
export async function deleteMember(targetUid) {
  assertNotImpersonating('Member deletion')

  const cleanUid = String(targetUid || '').trim()
  if (!cleanUid) {
    throw new Error('Target member identifier is required.')
  }

  const dedupeFingerprint = `delete-member|${cleanUid}`
  if (inFlightRequests.has(dedupeFingerprint)) {
    throw new Error('Member deletion is already in progress. Please wait.')
  }

  const idempotencyKey = generateClientRequestId('dm')
  const requestPromise = invokePrivilegedFunction(
    'delete-member',
    { targetUid: cleanUid },
    {
      idempotencyKey,
      fallbackError: 'Failed to delete member account.',
    }
  )

  inFlightRequests.set(dedupeFingerprint, requestPromise)
  try {
    return await requestPromise
  } finally {
    inFlightRequests.delete(dedupeFingerprint)
  }
}

export async function createBranch(form, _existingBranches = []) {
  assertNotImpersonating('Branch creation')
  return sbCreateBranch(form)
}

export async function updateBranch(id, data) {
  assertNotImpersonating('Branch updates')
  return sbUpdateBranch(id, data)
}

/**
 * Update a member's Auth + Profile login email via the authenticated server-side
 * `update-member-email` Edge Function (strictly Admin/Super Admin only).
 */
export async function changeMemberEmail(targetUid, newEmail) {
  assertNotImpersonating('Member email updates')

  const cleanUid = String(targetUid || '').trim()
  const cleanEmail = String(newEmail || '').trim().toLowerCase()

  if (!cleanUid) {
    throw new Error('Target member identifier is required.')
  }
  if (!cleanEmail) {
    throw new Error('New email address is required.')
  }

  const dedupeFingerprint = `update-email|${cleanUid}|${cleanEmail}`
  if (inFlightRequests.has(dedupeFingerprint)) {
    throw new Error('Email update is already in progress. Please wait.')
  }

  const idempotencyKey = generateClientRequestId('ue')
  const requestPromise = invokePrivilegedFunction(
    'update-member-email',
    { targetUid: cleanUid, newEmail: cleanEmail },
    {
      idempotencyKey,
      fallbackError: 'Failed to update member email address.',
    }
  )

  inFlightRequests.set(dedupeFingerprint, requestPromise)
  try {
    const result = await requestPromise
    return result?.profile ? [result.profile] : result
  } finally {
    inFlightRequests.delete(dedupeFingerprint)
  }
}
