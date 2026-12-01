// ============================================================================
// APEX Edge Function Core Handler — Privileged Member Provisioning
// ----------------------------------------------------------------------------
// Runs server-side inside `supabase/functions/create-member/index.ts`.
// Uses `SUPABASE_SERVICE_ROLE_KEY` exclusively on the server after validating
// the caller's JWT and resolving trusted DB permissions.
//
// Invariants:
//   - NEVER generates JJ IDs in JavaScript; strictly delegates to PostgreSQL
//     `get_next_jj_agent_code` RPC (and `trg_profiles_assign_jj_code` trigger).
//   - Preserves SM/KB/APEX backward compatibility for Admin-assigned codes.
//   - Performs compensating `auth.admin.deleteUser(uid)` rollback if profile
//     creation fails so orphaned Auth accounts are never left behind.
//   - Never logs or returns passwords, tokens, or service-role keys.
// ============================================================================

import {
  authenticateCaller,
  buildCorsHeaders,
  createIdempotencyStore,
  isValidAgentCode,
  isValidEmail,
  isValidPan,
  isValidUuid,
  jsonResponse,
  logServerDiagnostic,
  sanitizeErrorMessage,
} from './security.js'

const defaultIdempotencyStore = createIdempotencyStore({ ttlMs: 120_000, maxEntries: 500 })

function createClientError(message, { status = 500, code = 'MEMBER_CREATE_ERROR', rolledBack } = {}) {
  return Object.assign(new Error(message), {
    status,
    code,
    safeClientError: true,
    ...(rolledBack !== undefined ? { rolledBack } : {}),
  })
}

async function assertUniqueProfileValue(
  serviceClient,
  column,
  value,
  { caseInsensitive = false, excludeId = null, message }
) {
  let query = serviceClient.from('profiles').select('id')
  query = caseInsensitive ? query.ilike(column, value) : query.eq(column, value)
  if (excludeId) query = query.neq('id', excludeId)

  const { data: existing, error } = await query.maybeSingle()
  if (error) {
    logServerDiagnostic('create-member:uniqueness-check', error)
    throw createClientError('Failed to validate uniqueness against member directory.', {
      status: 500,
      code: 'UNIQUENESS_CHECK_FAILED',
    })
  }
  if (existing) {
    throw createClientError(message, { status: 409, code: 'DUPLICATE_VALUE' })
  }
}

/**
 * Strictly delegates sequential JJ Agent ID allocation to the PostgreSQL
 * sequence RPC (`agent_jj_code_seq` -> JJ00001, JJ00002, ...).
 * Never synthesizes IDs in JavaScript and never queries/updates `counters`.
 */
async function allocateDatabaseJjAgentCode(serviceClient) {
  const { data: rpcCode, error: rpcErr } = await serviceClient.rpc('get_next_jj_agent_code')
  if (!rpcErr && typeof rpcCode === 'string' && /^JJ\d{5,}$/i.test(rpcCode.trim())) {
    return rpcCode.trim().toUpperCase()
  }

  const { data: fallbackCode, error: fallbackErr } = await serviceClient.rpc('get_next_agent_code')
  if (!fallbackErr && typeof fallbackCode === 'string' && /^JJ\d{5,}$/i.test(fallbackCode.trim())) {
    return fallbackCode.trim().toUpperCase()
  }

  logServerDiagnostic('create-member:jj-allocator', rpcErr || fallbackErr || { code: 'JJ_ALLOCATOR_UNAVAILABLE' })
  throw createClientError('Centralized Agent ID generator is temporarily unavailable. Please try again.', {
    status: 500,
    code: 'JJ_ALLOCATOR_UNAVAILABLE',
  })
}

async function resolveSponsorForProvisioning(serviceClient, caller, body) {
  const rawReferredBy = typeof body.referredBy === 'string' ? body.referredBy.trim() : ''
  const rawSponsorCodeInput = typeof body.sponsorCodeInput === 'string' ? body.sponsorCodeInput.trim().toUpperCase() : ''

  let effectiveSponsorId = null

  if (rawReferredBy) {
    if (!isValidUuid(rawReferredBy)) {
      throw createClientError('Invalid Sponsor reference identifier.', {
        status: 400,
        code: 'INVALID_SPONSOR_ID',
      })
    }
    effectiveSponsorId = rawReferredBy
  } else if (rawSponsorCodeInput) {
    const { data: byCode, error: codeErr } = await serviceClient
      .from('profiles')
      .select('id')
      .ilike('sponsor_code', rawSponsorCodeInput)
      .maybeSingle()

    if (codeErr) {
      logServerDiagnostic('create-member:sponsor-code-lookup', codeErr)
      throw createClientError('Unable to look up Sponsor ID.', {
        status: 500,
        code: 'SPONSOR_LOOKUP_FAILED',
      })
    }
    if (!byCode?.id) {
      throw createClientError('Invalid Sponsor ID: Sponsor agent does not exist.', {
        status: 400,
        code: 'SPONSOR_NOT_FOUND',
      })
    }
    effectiveSponsorId = byCode.id
  } else if (!caller.isAdmin) {
    // Non-admin Rank 2+ recruiters default to recruiting directly under themselves
    if (body.explicitRoot === true) {
      throw createClientError('Unauthorized: only administrators can create root members without a sponsor.', {
        status: 403,
        code: 'ROOT_MEMBER_FORBIDDEN',
      })
    }
    effectiveSponsorId = caller.id
  }

  if (!effectiveSponsorId) {
    // Root member creation — strictly Admin/Super Admin only
    if (!caller.isAdmin) {
      throw createClientError('Unauthorized: only administrators can create root members without a sponsor.', {
        status: 403,
        code: 'ROOT_MEMBER_FORBIDDEN',
      })
    }
    return { sponsorId: null, sponsor: null }
  }

  // Non-admins may ONLY sponsor under themselves or an active agent inside their own downline
  if (!caller.isAdmin && effectiveSponsorId !== caller.id) {
    const { data: downlineRows, error: dlErr } = await serviceClient.rpc('get_downline', {
      p_agent_id: caller.id,
    })
    if (dlErr) {
      logServerDiagnostic('create-member:downline-check', dlErr)
      throw createClientError('Unable to verify sponsor hierarchy authorization.', {
        status: 500,
        code: 'HIERARCHY_CHECK_FAILED',
      })
    }
    const allowedDownlineIds = new Set((downlineRows || []).map((row) => row.id))
    if (!allowedDownlineIds.has(effectiveSponsorId)) {
      throw createClientError(
        'Unauthorized: you can only recruit under yourself or an active agent in your own downline.',
        { status: 403, code: 'SPONSOR_OUTSIDE_DOWNLINE' }
      )
    }
  }

  const { data: sponsor, error: spErr } = await serviceClient
    .from('profiles')
    .select('id, name, rank, status, sponsor_code')
    .eq('id', effectiveSponsorId)
    .maybeSingle()

  if (spErr) {
    logServerDiagnostic('create-member:sponsor-lookup', spErr)
    throw createClientError('Unable to verify sponsor record.', {
      status: 500,
      code: 'SPONSOR_LOOKUP_FAILED',
    })
  }
  if (!sponsor) {
    throw createClientError('Invalid Sponsor ID: Sponsor agent does not exist.', {
      status: 400,
      code: 'SPONSOR_NOT_FOUND',
    })
  }
  if (String(sponsor.status || '').trim().toLowerCase() !== 'active') {
    throw createClientError('Selected sponsor account is inactive and cannot recruit new members.', {
      status: 400,
      code: 'SPONSOR_INACTIVE',
    })
  }

  const sponsorRank = Number(sponsor.rank || 1)
  if (sponsorRank <= 1) {
    throw createClientError('This sponsor cannot recruit new members.', {
      status: 400,
      code: 'SPONSOR_RANK_1_BLOCKED',
    })
  }

  return { sponsorId: sponsor.id, sponsor }
}

export async function handleCreateMemberRequest(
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

  // 2. Enforce APEX provisioning permissions strictly from DB profile
  //    - Active Admin / Super Admin: full member provisioning
  //    - Active Rank 2–18 Sponsor: restricted recruitment strictly within own hierarchy
  //    - Rank 1 AO & all other accounts: strictly forbidden
  if (!caller.isAdmin && (caller.rank < 2 || caller.rank > 18)) {
    return jsonResponse(
      {
        error: 'Unauthorized: Rank 1 AO and non-recruiting accounts cannot create members.',
        code: 'FORBIDDEN_ROLE',
      },
      403,
      corsHeaders
    )
  }

  // 3. Parse JSON body safely
  let body = null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON request payload.', code: 'INVALID_JSON' }, 400, corsHeaders)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Request body must be a JSON object.', code: 'INVALID_BODY' }, 400, corsHeaders)
  }

  // 4. Reject privilege escalation attempts from non-admin or non-super-admin callers
  const requestedSuperAdmin = body.isSuperAdmin === true
  const requestedAdminFlag = body.isAdmin === true || (typeof body.role === 'string' && ['admin', 'super_admin'].includes(body.role.trim().toLowerCase()))
  const requestedStatus = body.status !== undefined && body.status !== null && String(body.status).trim() !== ''
    ? String(body.status).trim().toLowerCase()
    : 'active'
  const manualSponsorCode = typeof body.sponsorCode === 'string' ? body.sponsorCode.trim().toUpperCase() : ''

  if (!caller.isAdmin) {
    if (requestedSuperAdmin || requestedAdminFlag) {
      return jsonResponse(
        {
          error: 'Unauthorized: only Super Admins can grant administrative privileges.',
          code: 'PRIVILEGE_ESCALATION_BLOCKED',
        },
        403,
        corsHeaders
      )
    }
    if (requestedStatus !== 'active') {
      return jsonResponse(
        {
          error: 'Unauthorized: only administrators can create members with non-active status.',
          code: 'FORBIDDEN_STATUS',
        },
        403,
        corsHeaders
      )
    }
    if (manualSponsorCode) {
      return jsonResponse(
        {
          error: 'Unauthorized: only administrators can assign custom Agent IDs. Leave Agent ID blank for automatic JJ generation.',
          code: 'FORBIDDEN_MANUAL_AGENT_ID',
        },
        403,
        corsHeaders
      )
    }
  } else if (requestedSuperAdmin && !caller.isSuperAdmin) {
    return jsonResponse(
      {
        error: 'Unauthorized: only a Super Admin can create another Super Admin account.',
        code: 'SUPER_ADMIN_ONLY',
      },
      403,
      corsHeaders
    )
  }

  // 5. Validate request fields before touching any DB sequences or Auth state
  const cleanName = typeof body.name === 'string' ? body.name.trim() : ''
  if (cleanName.length < 2 || cleanName.length > 120) {
    return jsonResponse(
      { error: 'Member full name is required (2-120 characters).', code: 'INVALID_NAME' },
      400,
      corsHeaders
    )
  }

  const cleanPassword = typeof body.tempPassword === 'string'
    ? body.tempPassword.trim()
    : typeof body.password === 'string'
      ? body.password.trim()
      : ''
  if (cleanPassword.length < 6 || cleanPassword.length > 128) {
    return jsonResponse(
      { error: 'Temporary password must be at least 6 characters.', code: 'INVALID_PASSWORD' },
      400,
      corsHeaders
    )
  }

  const rankNum = Number(body.rank)
  if (!Number.isInteger(rankNum) || rankNum < 1 || rankNum > 18) {
    return jsonResponse(
      { error: 'Valid rank (1-18) is required.', code: 'INVALID_RANK' },
      400,
      corsHeaders
    )
  }

  if (requestedStatus !== 'active' && requestedStatus !== 'inactive') {
    return jsonResponse(
      { error: 'Status must be either "active" or "inactive".', code: 'INVALID_STATUS' },
      400,
      corsHeaders
    )
  }

  const panClean = typeof body.panNumber === 'string' ? body.panNumber.trim().toUpperCase() : ''
  if (panClean && !isValidPan(panClean)) {
    return jsonResponse(
      { error: 'Invalid PAN format (expected 10 characters, e.g. ABCDE1234F).', code: 'INVALID_PAN' },
      400,
      corsHeaders
    )
  }

  const phoneClean = typeof body.phone === 'string' ? body.phone.trim() : ''
  const providedEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  if (providedEmail && !isValidEmail(providedEmail)) {
    return jsonResponse(
      { error: 'Please enter a valid email address.', code: 'INVALID_EMAIL' },
      400,
      corsHeaders
    )
  }

  if (manualSponsorCode && !isValidAgentCode(manualSponsorCode)) {
    return jsonResponse(
      { error: 'Invalid Agent ID format (3-20 alphanumeric characters).', code: 'INVALID_AGENT_CODE' },
      400,
      corsHeaders
    )
  }

  const branchId = typeof body.branchId === 'string' && body.branchId.trim() ? body.branchId.trim() : null
  if (branchId && !isValidUuid(branchId)) {
    return jsonResponse(
      { error: 'Invalid branch identifier.', code: 'INVALID_BRANCH_ID' },
      400,
      corsHeaders
    )
  }

  // 6. Duplicate submission / idempotency guard
  const idempotencyKey = req.headers?.get?.('x-idempotency-key') || body.clientRequestId || ''
  const idem = idempotencyStore.acquire(caller.id, idempotencyKey, nowMs)
  if (idem.state === 'in_flight') {
    return jsonResponse(
      {
        error: 'A duplicate member creation request is already in progress. Please wait.',
        code: 'DUPLICATE_IN_FLIGHT',
      },
      409,
      corsHeaders
    )
  }
  if (idem.state === 'completed') {
    return jsonResponse(idem.response, 200, corsHeaders)
  }

  let createdAuthUid = null

  try {
    // 7. Sponsor hierarchy validation
    const { sponsorId, sponsor } = await resolveSponsorForProvisioning(serviceClient, caller, body)
    if (sponsor) {
      const sponsorRank = Number(sponsor.rank || 1)
      if (rankNum >= sponsorRank) {
        throw createClientError(
          `Recruitment rank violation: Sponsor at Rank ${sponsorRank} cannot recruit an agent at Rank ${rankNum}.`,
          { status: 400, code: 'RANK_VIOLATION' }
        )
      }
      if (!caller.isAdmin && rankNum >= caller.rank) {
        throw createClientError(
          `Recruitment rank violation: Allowed ranks are only below Rank ${caller.rank}.`,
          { status: 403, code: 'CALLER_RANK_VIOLATION' }
        )
      }
    }

    // 8. Global uniqueness validation BEFORE touching PostgreSQL JJ sequence
    if (panClean) {
      await assertUniqueProfileValue(serviceClient, 'pan_number', panClean, {
        message: `PAN Number "${panClean}" is already registered to another agent.`,
      })
    }

    if (phoneClean) {
      await assertUniqueProfileValue(serviceClient, 'phone', phoneClean, {
        message: `Phone number "${phoneClean}" is already registered to another agent.`,
      })
    }

    if (providedEmail) {
      await assertUniqueProfileValue(serviceClient, 'email', providedEmail, {
        caseInsensitive: true,
        message: `Email address "${providedEmail}" is already registered.`,
      })
    }

    if (manualSponsorCode) {
      await assertUniqueProfileValue(serviceClient, 'sponsor_code', manualSponsorCode, {
        caseInsensitive: true,
        message: `Agent ID "${manualSponsorCode}" is already assigned to another agent. Please choose a unique Agent ID.`,
      })
    }

    // 9. Resolve Agent ID strictly via PostgreSQL JJ allocator (or Admin-supplied code)
    const sponsorCode = manualSponsorCode || (await allocateDatabaseJjAgentCode(serviceClient))

    // 10. Resolve final login email & check uniqueness for auto-generated address
    const finalEmail = providedEmail || `${sponsorCode.toLowerCase()}@apex.local`
    if (!providedEmail) {
      await assertUniqueProfileValue(serviceClient, 'email', finalEmail, {
        caseInsensitive: true,
        message: `Email address "${finalEmail}" is already registered.`,
      })
    }

    // 11. Create confirmed Supabase Auth user via server-side service role
    const { data: authData, error: authError } = await serviceClient.auth.admin.createUser({
      email: finalEmail,
      password: cleanPassword,
      email_confirm: true,
      user_metadata: {
        name: cleanName,
        sponsor_code: sponsorCode,
      },
    })

    if (authError || !authData?.user?.id) {
      const rawAuthMsg = String(authError?.message || '')
      logServerDiagnostic('create-member:auth-create', authError || { code: 'AUTH_CREATE_FAILED' })
      if (/already.*registered|already.*exists|duplicate/i.test(rawAuthMsg)) {
        throw createClientError(
          `Email address "${finalEmail}" is already registered in authentication (possibly from an incomplete previous attempt). Please use another email or clear the incomplete auth account.`,
          { status: 409, code: 'AUTH_EMAIL_DUPLICATE' }
        )
      }
      throw createClientError('Failed to create user authentication credentials.', {
        status: 400,
        code: 'AUTH_CREATE_FAILED',
      })
    }

    createdAuthUid = authData.user.id

    // 12. Compute trusted target privilege flags strictly on server
    const isSuper = caller.isSuperAdmin && requestedSuperAdmin
    const isAdmin = isSuper
    const role = isSuper ? 'super_admin' : 'agent'
    const finalStatus = caller.isAdmin ? requestedStatus : 'active'

    const profilePayload = {
      id: createdAuthUid,
      name: cleanName,
      email: finalEmail,
      phone: phoneClean || null,
      rank: rankNum,
      role,
      is_super_admin: isSuper,
      is_admin: isAdmin,
      branch_id: branchId || (!caller.isAdmin ? caller.branchId || null : null),
      status: finalStatus,
      sponsor_code: sponsorCode,
      sponsor_id: sponsorId,
      pan_number: panClean || null,
      bank_details: {},
      business_volume: 0,
      accumulated_volume: 0,
    }

    const { data: createdProfile, error: insertProfErr } = await serviceClient
      .from('profiles')
      .insert([profilePayload])
      .select('id, name, email, phone, rank, role, status, sponsor_code, sponsor_id, branch_id, is_admin, is_super_admin')
      .single()

    if (insertProfErr || !createdProfile) {
      // Compensating cleanup: delete Auth user immediately so zero orphan remains
      let rollbackOk = false
      try {
        const { error: delErr } = await serviceClient.auth.admin.deleteUser(createdAuthUid)
        rollbackOk = !delErr
        if (delErr) {
          logServerDiagnostic('create-member:auth-rollback', delErr)
        }
      } catch (rbEx) {
        rollbackOk = false
        logServerDiagnostic('create-member:auth-rollback-exception', rbEx)
      }
      createdAuthUid = null

      const errCode = String(insertProfErr?.code || '')
      const isConflict = errCode === '23505' || /duplicate key|unique constraint/i.test(String(insertProfErr?.message || ''))
      logServerDiagnostic('create-member:profile-insert', insertProfErr || { code: 'PROFILE_INSERT_FAILED' }, {
        isConflict,
        rolledBack: rollbackOk,
      })

      // Never expose raw PostgreSQL table, column, constraint, or trigger details to clients
      const baseMsg = isConflict
        ? 'Member creation conflict: duplicate Agent ID, email, phone, or PAN detected.'
        : 'Failed to create member profile record.'

      throw createClientError(
        rollbackOk
          ? `${baseMsg} Authentication account was safely rolled back.`
          : `${baseMsg} Cleanup notice: manual auth reconciliation may be required.`,
        {
          status: isConflict ? 409 : 500,
          code: isConflict ? 'PROFILE_CONFLICT' : 'PROFILE_INSERT_FAILED',
          rolledBack: rollbackOk,
        }
      )
    }

    // 13. Best-effort audit log entry (NEVER logs password, token, or keys)
    try {
      await serviceClient.from('audit_logs').insert([
        {
          type: 'MEMBER_CREATED',
          action: 'CREATE_MEMBER',
          performed_by: caller.id,
          performed_by_email: caller.email || null,
          target_uid: createdProfile.id,
          target_agent_code: createdProfile.sponsor_code || sponsorCode,
          target_agent_name: createdProfile.name,
          new_values: {
            sponsor_code: createdProfile.sponsor_code || sponsorCode,
            email: createdProfile.email,
            rank: createdProfile.rank,
            role: createdProfile.role,
            status: createdProfile.status,
            sponsor_id: createdProfile.sponsor_id,
          },
          success: true,
        },
      ])
    } catch {
      // Do not fail a committed member creation if audit table insert fails
    }

    const responsePayload = {
      success: true,
      uid: createdProfile.id,
      sponsorCode: createdProfile.sponsor_code || sponsorCode,
      email: createdProfile.email || finalEmail,
      profile: createdProfile,
    }

    if (idem.state === 'acquired') {
      idem.complete(responsePayload)
    }

    return jsonResponse(responsePayload, 201, corsHeaders)
  } catch (err) {
    if (createdAuthUid) {
      // Defensive catch-all rollback if an unexpected error happened post-Auth-create
      try {
        await serviceClient.auth.admin.deleteUser(createdAuthUid)
      } catch {
        // Swallow cleanup error after best-effort rollback
      }
    }
    if (idem.state === 'acquired') {
      idem.release()
    }
    if (!err?.safeClientError) {
      logServerDiagnostic('create-member:unexpected', err)
    }
    const status = err?.safeClientError ? Number(err?.status) || 500 : 500
    const safeMessage = err?.safeClientError
      ? sanitizeErrorMessage(err, 'Could not create member.')
      : 'Could not create member. Please try again.'
    return jsonResponse(
      {
        error: safeMessage,
        code: err?.safeClientError ? err?.code || 'MEMBER_CREATE_ERROR' : 'MEMBER_CREATE_ERROR',
        ...(err?.rolledBack !== undefined ? { rolledBack: err.rolledBack } : {}),
      },
      status,
      corsHeaders
    )
  }
}
