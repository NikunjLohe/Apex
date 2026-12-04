// ============================================================================
// APEX Edge Function Core Handler — Privileged Member Deletion
// ----------------------------------------------------------------------------
// Runs server-side inside `supabase/functions/delete-member/index.ts`.
// Uses server-only Supabase secret credentials exclusively after validating
// the caller's JWT and verifying active Super Admin authority from trusted
// database records.
//
// Invariants:
//   - Strictly Super Admin ONLY (active account, not impersonating).
//   - Never allows self-deletion or deleting any Super Admin account.
//   - Blocks deletion whenever the member has linked downline agents,
//     customers, policies, payments, commissions, payouts, or historical/locked
//     MFA/CMD records so financial & hierarchy history is never broken.
//   - Deletes Auth user (which cascades `public.profiles` atomically via
//     `profiles_id_fkey ON DELETE CASCADE`) and handles orphan profiles safely.
//   - Records a best-effort audit trail in `public.audit_logs`.
//   - Never logs or returns secrets, passwords, tokens, or raw PostgreSQL details.
// ============================================================================

import {
  authenticateCaller,
  buildCorsHeaders,
  createIdempotencyStore,
  isValidUuid,
  jsonResponse,
  logServerDiagnostic,
  sanitizeErrorMessage,
} from './security.js'

const defaultIdempotencyStore = createIdempotencyStore({ ttlMs: 120_000, maxEntries: 500 })

function createClientError(message, { status = 500, code = 'MEMBER_DELETE_ERROR', blockers } = {}) {
  return Object.assign(new Error(message), {
    status,
    code,
    safeClientError: true,
    ...(blockers ? { blockers } : {}),
  })
}

function getCurrentIstYm(nowMs = Date.now()) {
  const ist = new Date(nowMs + 5.5 * 60 * 60 * 1000)
  return ist.getUTCFullYear() * 100 + (ist.getUTCMonth() + 1)
}

async function countMatchingRows(serviceClient, table, column, targetUid, diagnosticTag) {
  const { data, count, error } = await serviceClient
    .from(table)
    .select('id', { count: 'exact' })
    .eq(column, targetUid)
    .limit(1)

  if (error) {
    logServerDiagnostic(diagnosticTag, error)
    throw createClientError('Unable to verify member dependencies before deletion.', {
      status: 500,
      code: 'DEPENDENCY_CHECK_FAILED',
    })
  }

  if (typeof count === 'number') return count
  return Array.isArray(data) ? data.length : 0
}

async function countProtectedMfaRecords(serviceClient, targetUid, nowMs) {
  const { data, error } = await serviceClient
    .from('agent_mfa_records')
    .select('id, month, year, is_locked, total_mfa_business')
    .eq('agent_id', targetUid)

  if (error) {
    // Gracefully skip only if optional MFA table is absent in legacy test schemas
    const msg = String(error?.message || '').toLowerCase()
    if (error?.code === '42P01' || error?.code === 'PGRST205' || msg.includes('agent_mfa_records')) {
      return 0
    }
    logServerDiagnostic('delete-member:mfa-check', error)
    throw createClientError('Unable to verify MFA records before deletion.', {
      status: 500,
      code: 'DEPENDENCY_CHECK_FAILED',
    })
  }

  const nowYm = getCurrentIstYm(nowMs)
  return (data || []).filter((r) => {
    const ym = Number(r.year || 0) * 100 + Number(r.month || 0)
    return Boolean(r.is_locked) || Number(r.total_mfa_business || 0) > 0 || (ym > 0 && ym < nowYm)
  }).length
}

async function countProtectedCmdRecords(serviceClient, targetUid) {
  const { data, error } = await serviceClient
    .from('agent_cmd_records')
    .select('id, is_locked, total_cmd_business')
    .eq('agent_id', targetUid)

  if (error) {
    const msg = String(error?.message || '').toLowerCase()
    if (error?.code === '42P01' || error?.code === 'PGRST205' || msg.includes('agent_cmd_records')) {
      return 0
    }
    logServerDiagnostic('delete-member:cmd-check', error)
    throw createClientError('Unable to verify CMD records before deletion.', {
      status: 500,
      code: 'DEPENDENCY_CHECK_FAILED',
    })
  }

  return (data || []).filter(
    (r) => Boolean(r.is_locked) || Number(r.total_cmd_business || 0) > 0
  ).length
}

function formatBlockerSummary(blockers) {
  const parts = []
  const add = (n, singular, plural) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? singular : plural}`)
  }
  add(blockers.downline, 'downline agent', 'downline agents')
  add(blockers.customers, 'customer', 'customers')
  add(blockers.policies, 'policy', 'policies')
  add(blockers.payments, 'payment', 'payments')
  add(blockers.commissions, 'commission entry', 'commission entries')
  add(blockers.payouts, 'payout', 'payouts')
  add(blockers.mfaRecords, 'historical/locked MFA record', 'historical/locked MFA records')
  add(blockers.cmdRecords, 'historical/locked CMD record', 'historical/locked CMD records')
  return parts
}

function isAuthUserNotFoundError(err) {
  const status = Number(err?.status || 0)
  const msg = String(err?.message || '').toLowerCase()
  return status === 404 || msg.includes('user not found') || msg.includes('not found')
}

export async function handleDeleteMemberRequest(
  req,
  {
    authClient,
    serviceClient,
    allowedOrigins = '',
    idempotencyStore = defaultIdempotencyStore,
    nowMs = Date.now(),
  }
) {
  const corsHeaders = buildCorsHeaders(req, allowedOrigins)

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405, corsHeaders)
  }

  // 1. Server-side JWT verification + trusted DB caller lookup
  const authResult = await authenticateCaller(req, { authClient, serviceClient, nowMs })
  if (!authResult.ok) {
    return jsonResponse({ error: authResult.error, code: authResult.code }, authResult.status, corsHeaders)
  }
  const { caller } = authResult

  // 2. Strictly Super Admin ONLY
  if (!caller.isSuperAdmin) {
    return jsonResponse(
      {
        error: 'Unauthorized: only a Super Admin can delete member accounts.',
        code: 'SUPER_ADMIN_ONLY',
      },
      403,
      corsHeaders
    )
  }

  // 3. Parse and validate body
  let body = null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON request payload.', code: 'INVALID_JSON' }, 400, corsHeaders)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Request body must be a JSON object.', code: 'INVALID_BODY' }, 400, corsHeaders)
  }

  const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : ''
  if (!isValidUuid(targetUid)) {
    return jsonResponse(
      { error: 'Valid target member identifier is required.', code: 'INVALID_TARGET_UID' },
      400,
      corsHeaders
    )
  }

  if (targetUid === caller.id) {
    return jsonResponse(
      { error: 'You cannot delete your own account.', code: 'SELF_DELETE_FORBIDDEN' },
      403,
      corsHeaders
    )
  }

  // 4. Duplicate submission guard
  const idempotencyKey = req.headers?.get?.('x-idempotency-key') || body.clientRequestId || ''
  const idem = idempotencyStore.acquire(caller.id, idempotencyKey, nowMs)
  if (idem.state === 'in_flight') {
    return jsonResponse(
      {
        error: 'A member deletion request is already in progress. Please wait.',
        code: 'DUPLICATE_IN_FLIGHT',
      },
      409,
      corsHeaders
    )
  }
  if (idem.state === 'completed') {
    return jsonResponse(idem.response, 200, corsHeaders)
  }

  try {
    // 5. Load target member profile from trusted DB
    const { data: targetProfile, error: targetProfErr } = await serviceClient
      .from('profiles')
      .select('id, name, email, sponsor_code, rank, role, status, is_admin, is_super_admin, sponsor_id')
      .eq('id', targetUid)
      .maybeSingle()

    if (targetProfErr) {
      logServerDiagnostic('delete-member:target-profile-lookup', targetProfErr)
      throw createClientError('Failed to load target member profile.', {
        status: 500,
        code: 'TARGET_LOOKUP_FAILED',
      })
    }
    if (!targetProfile) {
      throw createClientError('Target member profile not found.', {
        status: 404,
        code: 'TARGET_NOT_FOUND',
      })
    }

    // 6. Never allow deleting any Super Admin account
    const targetIsSuperAdmin =
      targetProfile.is_super_admin === true ||
      String(targetProfile.role || '').trim().toLowerCase() === 'super_admin'
    if (targetIsSuperAdmin) {
      throw createClientError('Super Admin accounts cannot be deleted.', {
        status: 403,
        code: 'SUPER_ADMIN_DELETE_FORBIDDEN',
      })
    }

    // 7. Referential integrity & financial history protection checks
    const [
      downline,
      customers,
      policies,
      payments,
      commDirect,
      commOrig,
      payouts,
      mfaRecords,
      cmdRecords,
    ] = await Promise.all([
      countMatchingRows(serviceClient, 'profiles', 'sponsor_id', targetUid, 'delete-member:downline-check'),
      countMatchingRows(serviceClient, 'customers', 'enrolled_by', targetUid, 'delete-member:customers-check'),
      countMatchingRows(serviceClient, 'policies', 'agent_id', targetUid, 'delete-member:policies-check'),
      countMatchingRows(serviceClient, 'payments', 'agent_id', targetUid, 'delete-member:payments-check'),
      countMatchingRows(serviceClient, 'commission_ledger', 'agent_id', targetUid, 'delete-member:commissions-check'),
      countMatchingRows(
        serviceClient,
        'commission_ledger',
        'original_agent_id',
        targetUid,
        'delete-member:orig-commissions-check'
      ),
      countMatchingRows(serviceClient, 'payouts', 'agent_id', targetUid, 'delete-member:payouts-check'),
      countProtectedMfaRecords(serviceClient, targetUid, nowMs),
      countProtectedCmdRecords(serviceClient, targetUid),
    ])

    const blockers = {
      downline,
      customers,
      policies,
      payments,
      commissions: Math.max(commDirect, commOrig),
      payouts,
      mfaRecords,
      cmdRecords,
    }
    const summaryParts = formatBlockerSummary(blockers)
    if (summaryParts.length > 0) {
      const label = targetProfile.sponsor_code
        ? `${targetProfile.name} (${targetProfile.sponsor_code})`
        : targetProfile.name || 'this member'
      throw createClientError(
        `Cannot delete ${label} because they have linked records: ${summaryParts.join(', ')}. Reassign downline agents or set Status to Inactive instead to preserve business and financial history.`,
        {
          status: 409,
          code: 'MEMBER_HAS_LINKED_RECORDS',
          blockers,
        }
      )
    }

    // 8. Delete Auth user (cascades `public.profiles` atomically via `profiles_id_fkey ON DELETE CASCADE`)
    let authUserExists = false
    if (typeof serviceClient.auth?.admin?.getUserById === 'function') {
      const { data: authLookup, error: authLookupErr } = await serviceClient.auth.admin.getUserById(targetUid)
      if (authLookupErr && !isAuthUserNotFoundError(authLookupErr)) {
        logServerDiagnostic('delete-member:auth-lookup', authLookupErr)
        throw createClientError('Unable to verify member authentication account.', {
          status: 500,
          code: 'AUTH_LOOKUP_FAILED',
        })
      }
      authUserExists = Boolean(authLookup?.user?.id)
    }

    if (authUserExists) {
      const { error: authDeleteErr } = await serviceClient.auth.admin.deleteUser(targetUid)
      if (authDeleteErr) {
        logServerDiagnostic('delete-member:auth-delete', authDeleteErr)
        const rawMsg = String(authDeleteErr?.message || '')
        const isConstraint =
          /foreign key|constraint|violates|23503|closed\/locked mfa|database error deleting user/i.test(rawMsg)
        throw createClientError(
          isConstraint
            ? 'Cannot delete member because linked database records still reference this account. Set Status to Inactive instead.'
            : 'Failed to delete member authentication account.',
          {
            status: isConstraint ? 409 : 500,
            code: isConstraint ? 'MEMBER_DELETE_BLOCKED' : 'AUTH_DELETE_FAILED',
          }
        )
      }
    }

    // 9. Ensure `public.profiles` row is deleted (handles orphan profiles or non-cascading mocks)
    const { data: remainingProfile, error: remErr } = await serviceClient
      .from('profiles')
      .select('id')
      .eq('id', targetUid)
      .maybeSingle()

    if (remErr) {
      logServerDiagnostic('delete-member:post-auth-profile-check', remErr)
    }

    if (remainingProfile) {
      const { error: profDelErr } = await serviceClient.from('profiles').delete().eq('id', targetUid)
      if (profDelErr) {
        logServerDiagnostic('delete-member:profile-delete', profDelErr)
        const errCode = String(profDelErr?.code || '')
        const isConstraint =
          errCode === '23503' ||
          /foreign key|constraint|violates|closed\/locked mfa/i.test(String(profDelErr?.message || ''))
        throw createClientError(
          isConstraint
            ? 'Cannot delete member because linked database records still reference this account. Set Status to Inactive instead.'
            : 'Failed to delete member profile.',
          {
            status: isConstraint ? 409 : 500,
            code: isConstraint ? 'MEMBER_DELETE_BLOCKED' : 'PROFILE_DELETE_FAILED',
          }
        )
      }
    }

    // 10. Best-effort audit log (never logs secrets or tokens)
    try {
      await serviceClient.from('audit_logs').insert([
        {
          type: 'MEMBER_DELETED',
          action: 'DELETE_MEMBER',
          performed_by: caller.id,
          performed_by_email: caller.email || null,
          target_uid: targetUid,
          target_agent_code: targetProfile.sponsor_code || null,
          target_agent_name: targetProfile.name || null,
          old_values: {
            name: targetProfile.name,
            email: targetProfile.email,
            sponsor_code: targetProfile.sponsor_code,
            rank: targetProfile.rank,
            role: targetProfile.role,
            status: targetProfile.status,
            sponsor_id: targetProfile.sponsor_id,
          },
          new_values: null,
          success: true,
        },
      ])
    } catch {
      // Do not fail committed deletion if audit log insert fails
    }

    const responsePayload = {
      success: true,
      deletedUid: targetUid,
      sponsorCode: targetProfile.sponsor_code || null,
      name: targetProfile.name || null,
      email: targetProfile.email || null,
    }

    if (idem.state === 'acquired') {
      idem.complete(responsePayload)
    }

    return jsonResponse(responsePayload, 200, corsHeaders)
  } catch (err) {
    if (idem.state === 'acquired') {
      idem.release()
    }
    if (!err?.safeClientError) {
      logServerDiagnostic('delete-member:unexpected', err)
    }
    const status = err?.safeClientError ? Number(err?.status) || 500 : 500
    const safeMessage = err?.safeClientError
      ? sanitizeErrorMessage(err, 'Failed to delete member account.')
      : 'Failed to delete member account. Please try again.'
    return jsonResponse(
      {
        error: safeMessage,
        code: err?.safeClientError ? err?.code || 'MEMBER_DELETE_ERROR' : 'MEMBER_DELETE_ERROR',
        ...(err?.blockers ? { blockers: err.blockers } : {}),
      },
      status,
      corsHeaders
    )
  }
}
