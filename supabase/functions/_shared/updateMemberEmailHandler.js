// ============================================================================
// APEX Edge Function Core Handler — Privileged Member Email Update
// ----------------------------------------------------------------------------
// Runs server-side inside `supabase/functions/update-member-email/index.ts`.
// Uses `SUPABASE_SERVICE_ROLE_KEY` exclusively on the server after validating
// the caller's JWT and verifying active Admin / Super Admin authority from
// trusted database records.
//
// Invariants:
//   - Strictly Admin / Super Admin ONLY (active account, not impersonating).
//   - Validates target member exists in BOTH `public.profiles` and Supabase Auth.
//   - Enforces case-insensitive email uniqueness across members & Auth.
//   - Updates ONLY email (never modifies password or other account fields).
//   - Rolls back Auth email to `previousAuthEmail` if `public.profiles` update
//     fails so Auth and Profile records never drift out of sync.
//   - Never logs or returns secrets, passwords, tokens, or service-role keys.
// ============================================================================

import {
  authenticateCaller,
  buildCorsHeaders,
  createIdempotencyStore,
  isValidEmail,
  isValidUuid,
  jsonResponse,
  logServerDiagnostic,
  sanitizeErrorMessage,
} from './security.js'

const defaultIdempotencyStore = createIdempotencyStore({ ttlMs: 120_000, maxEntries: 500 })

function createClientError(message, { status = 500, code = 'EMAIL_UPDATE_ERROR', rolledBack } = {}) {
  return Object.assign(new Error(message), {
    status,
    code,
    safeClientError: true,
    ...(rolledBack !== undefined ? { rolledBack } : {}),
  })
}

export async function handleUpdateMemberEmailRequest(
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

  // 2. Strictly Admin / Super Admin ONLY
  if (!caller.isAdmin) {
    return jsonResponse(
      {
        error: 'Unauthorized: only administrators can update member login emails.',
        code: 'ADMIN_ONLY',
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
  const cleanEmail = typeof body.newEmail === 'string' ? body.newEmail.trim().toLowerCase() : ''

  if (!isValidUuid(targetUid)) {
    return jsonResponse(
      { error: 'Valid target member identifier is required.', code: 'INVALID_TARGET_UID' },
      400,
      corsHeaders
    )
  }

  if (!isValidEmail(cleanEmail)) {
    return jsonResponse(
      { error: 'Please enter a valid email address.', code: 'INVALID_EMAIL' },
      400,
      corsHeaders
    )
  }

  // 4. Duplicate submission guard
  const idempotencyKey = req.headers?.get?.('x-idempotency-key') || body.clientRequestId || ''
  const idem = idempotencyStore.acquire(caller.id, idempotencyKey, nowMs)
  if (idem.state === 'in_flight') {
    return jsonResponse(
      {
        error: 'An email update request is already in progress. Please wait.',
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
    // 5. Verify target member exists in `public.profiles`
    const { data: targetProfile, error: targetProfErr } = await serviceClient
      .from('profiles')
      .select('id, name, email, sponsor_code, status, role, is_super_admin')
      .eq('id', targetUid)
      .maybeSingle()

    if (targetProfErr) {
      logServerDiagnostic('update-member-email:target-profile-lookup', targetProfErr)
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

    // Prevent non-super-admin from modifying a Super Admin's login email
    const targetIsSuperAdmin =
      targetProfile.is_super_admin === true ||
      String(targetProfile.role || '').trim().toLowerCase() === 'super_admin'
    if (targetIsSuperAdmin && !caller.isSuperAdmin) {
      throw createClientError('Unauthorized: only a Super Admin can modify a Super Admin email address.', {
        status: 403,
        code: 'SUPER_ADMIN_TARGET_FORBIDDEN',
      })
    }

    // 6. Verify target member exists in Supabase Auth & capture previous email for rollback
    const { data: targetAuthData, error: targetAuthErr } = await serviceClient.auth.admin.getUserById(targetUid)
    if (targetAuthErr || !targetAuthData?.user?.id) {
      if (targetAuthErr) {
        logServerDiagnostic('update-member-email:target-auth-lookup', targetAuthErr)
      }
      throw createClientError('Target authentication account not found.', {
        status: 404,
        code: 'TARGET_AUTH_NOT_FOUND',
      })
    }

    const previousProfileEmail = (targetProfile.email || '').trim().toLowerCase()
    const previousAuthEmail = (targetAuthData.user.email || '').trim().toLowerCase()

    if (cleanEmail === previousProfileEmail && cleanEmail === previousAuthEmail) {
      throw createClientError('New email must be different from current email.', {
        status: 400,
        code: 'EMAIL_UNCHANGED',
      })
    }

    // 7. Enforce case-insensitive email uniqueness across `public.profiles`
    const { data: existingDup, error: dupErr } = await serviceClient
      .from('profiles')
      .select('id')
      .ilike('email', cleanEmail)
      .neq('id', targetUid)
      .maybeSingle()

    if (dupErr) {
      logServerDiagnostic('update-member-email:uniqueness-check', dupErr)
      throw createClientError('Unable to verify email uniqueness.', {
        status: 500,
        code: 'EMAIL_UNIQUENESS_CHECK_FAILED',
      })
    }
    if (existingDup) {
      throw createClientError(`Email address "${cleanEmail}" is already registered to another member.`, {
        status: 409,
        code: 'EMAIL_DUPLICATE',
      })
    }

    // 8. Phase A: Update Supabase Auth email ONLY (preserves password and all other fields)
    const { error: authUpdateErr } = await serviceClient.auth.admin.updateUserById(targetUid, {
      email: cleanEmail,
      email_confirm: true,
    })

    if (authUpdateErr) {
      const rawAuthMsg = String(authUpdateErr?.message || '')
      logServerDiagnostic('update-member-email:auth-update', authUpdateErr)
      if (/already.*registered|already.*exists|duplicate|unique/i.test(rawAuthMsg)) {
        throw createClientError(`Email address "${cleanEmail}" is already registered to another member.`, {
          status: 409,
          code: 'AUTH_EMAIL_DUPLICATE',
        })
      }
      throw createClientError('Failed to update authentication email.', {
        status: 400,
        code: 'AUTH_UPDATE_FAILED',
      })
    }

    // 9. Phase B: Update `public.profiles.email`; roll back Auth email if DB write fails
    const { data: updatedProfile, error: profUpdateErr } = await serviceClient
      .from('profiles')
      .update({ email: cleanEmail })
      .eq('id', targetUid)
      .select('id, name, email, sponsor_code')
      .single()

    if (profUpdateErr || !updatedProfile) {
      let rollbackOk = false
      if (previousAuthEmail && previousAuthEmail !== cleanEmail) {
        try {
          const { error: rbErr } = await serviceClient.auth.admin.updateUserById(targetUid, {
            email: previousAuthEmail,
            email_confirm: true,
          })
          rollbackOk = !rbErr
          if (rbErr) {
            logServerDiagnostic('update-member-email:auth-rollback', rbErr)
          }
        } catch (rbEx) {
          rollbackOk = false
          logServerDiagnostic('update-member-email:auth-rollback-exception', rbEx)
        }
      }

      const errCode = String(profUpdateErr?.code || '')
      const isConflict = errCode === '23505' || /duplicate key|unique constraint/i.test(String(profUpdateErr?.message || ''))
      logServerDiagnostic('update-member-email:profile-update', profUpdateErr || { code: 'PROFILE_UPDATE_FAILED' }, {
        isConflict,
        rolledBack: rollbackOk,
      })

      // Never expose raw PostgreSQL table, column, constraint, or trigger details to clients
      const baseMsg = isConflict
        ? `Email address "${cleanEmail}" is already registered to another member.`
        : 'Failed to update member profile email.'

      throw createClientError(
        rollbackOk
          ? `${baseMsg} Authentication email was safely rolled back.`
          : `${baseMsg} Manual Auth/Profile email reconciliation may be required.`,
        {
          status: isConflict ? 409 : 500,
          code: isConflict ? 'PROFILE_EMAIL_CONFLICT' : 'PROFILE_UPDATE_FAILED',
          rolledBack: rollbackOk,
        }
      )
    }

    // 10. Best-effort audit log (never logs secrets or tokens)
    try {
      await serviceClient.from('audit_logs').insert([
        {
          type: 'EMAIL_CHANGED',
          action: 'UPDATE_MEMBER_EMAIL',
          performed_by: caller.id,
          performed_by_email: caller.email || null,
          target_uid: targetUid,
          target_agent_code: targetProfile.sponsor_code || null,
          target_agent_name: targetProfile.name || null,
          old_values: { email: previousProfileEmail || previousAuthEmail },
          new_values: { email: cleanEmail },
          success: true,
        },
      ])
    } catch {
      // Do not fail committed email update if audit log insert fails
    }

    const responsePayload = {
      success: true,
      targetUid,
      email: updatedProfile.email,
      previousEmail: previousProfileEmail || previousAuthEmail,
      profile: updatedProfile,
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
      logServerDiagnostic('update-member-email:unexpected', err)
    }
    const status = err?.safeClientError ? Number(err?.status) || 500 : 500
    const safeMessage = err?.safeClientError
      ? sanitizeErrorMessage(err, 'Failed to update member email address.')
      : 'Failed to update member email address. Please try again.'
    return jsonResponse(
      {
        error: safeMessage,
        code: err?.safeClientError ? err?.code || 'EMAIL_UPDATE_ERROR' : 'EMAIL_UPDATE_ERROR',
        ...(err?.rolledBack !== undefined ? { rolledBack: err.rolledBack } : {}),
      },
      status,
      corsHeaders
    )
  }
}
