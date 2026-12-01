// ============================================================================
// APEX Edge Functions — Shared Security, Auth, Validation & Idempotency Module
// ----------------------------------------------------------------------------
// Pure Web/ESM module executed directly by Supabase Edge Functions (Deno) and
// imported directly by unit/integration tests (Node.js) so production security
// logic is tested verbatim with zero duplication.
//
// Security guarantees:
//   - Never trusts client-supplied role, rank, userId, or permission flags.
//   - Always validates Bearer JWT via Supabase Auth (`auth.getUser(token)`).
//   - Always loads authoritative caller profile + active status from DB.
//   - Rejects writes during active read-only `admin_sessions` impersonation.
//   - Never logs or returns secrets, passwords, tokens, or service-role keys.
// ============================================================================

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/
const AGENT_CODE_REGEX = /^[A-Z0-9_-]{3,20}$/

export function buildCorsHeaders(req, allowedOriginsEnv = '') {
  const requestOrigin = req?.headers?.get?.('origin') || ''
  const allowlist = String(allowedOriginsEnv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  let allowOrigin = '*'
  if (allowlist.length > 0) {
    allowOrigin = allowlist.includes(requestOrigin) ? requestOrigin : allowlist[0]
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-idempotency-key',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  }
}

export function jsonResponse(payload, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export function extractBearerToken(req) {
  const authHeader = req?.headers?.get?.('authorization') || req?.headers?.get?.('Authorization') || ''
  if (!authHeader || typeof authHeader !== 'string') return null
  const match = authHeader.match(/^Bearer\s+(\S+)$/i)
  if (!match || !match[1]) return null
  const token = match[1].trim()
  return token.length > 0 ? token : null
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim())
}

export function isValidEmail(value) {
  if (typeof value !== 'string') return false
  const clean = value.trim().toLowerCase()
  return clean.length >= 5 && clean.length <= 254 && EMAIL_REGEX.test(clean)
}

export function isValidPan(value) {
  return typeof value === 'string' && PAN_REGEX.test(value.trim().toUpperCase())
}

export function isValidAgentCode(value) {
  return typeof value === 'string' && AGENT_CODE_REGEX.test(value.trim().toUpperCase())
}

const DB_LEAK_REGEX =
  /(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|sb_secret_[A-Za-z0-9_-]+|service_role|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEYS|violates\s+(?:unique|foreign\s+key|not-null|check)\s+constraint|duplicate\s+key\s+value|relation\s+"[^"]+"|column\s+"[^"]+"|constraint\s+"[^"]+"|schema\s+"[^"]+"|trigger\s+"[^"]+"|function\s+public\.|public\.[a-z_][a-z0-9_]*|pg_[a-z0-9_]+|PGRST\d+|SQLSTATE|syntax\s+error\s+at\s+or\s+near|null\s+value\s+in\s+column|invalid\s+input\s+syntax|permission\s+denied\s+for)/i

export function sanitizeErrorMessage(err, fallback = 'An unexpected server error occurred.') {
  const raw = typeof err === 'string' ? err : err?.message
  if (!raw || typeof raw !== 'string') return fallback
  // Never reflect JWTs, bearer headers, secret/service-role markers, or PostgreSQL schema/constraint internals
  if (DB_LEAK_REGEX.test(raw)) {
    return fallback
  }
  return raw
}

/**
 * Resolve a modern Supabase Edge Function API key from platform-injected JSON
 * maps (`SUPABASE_PUBLISHABLE_KEYS` / `SUPABASE_SECRET_KEYS`, e.g.
 * `{"default":"sb_secret_..."}`) with safe fallback to legacy flat env vars
 * during zero-downtime migration overlap.
 */
export function resolveEdgeRuntimeKey(keysEnvRaw, { keyName = 'default', prefix = '', fallbackEnv = '' } = {}) {
  const matchesPrefix = (val) =>
    typeof val === 'string' && val.trim().length > 0 && (!prefix || val.trim().startsWith(prefix))

  if (typeof keysEnvRaw === 'string' && keysEnvRaw.trim().length > 0) {
    const trimmed = keysEnvRaw.trim()
    if (matchesPrefix(trimmed) && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return trimmed
    }
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (matchesPrefix(parsed[keyName])) {
          return parsed[keyName].trim()
        }
        const firstValid = Object.values(parsed).find((v) => matchesPrefix(v))
        if (firstValid) return firstValid.trim()
      } else if (Array.isArray(parsed)) {
        const firstValid = parsed.find((v) => matchesPrefix(v))
        if (firstValid) return firstValid.trim()
      }
    } catch {
      // Malformed JSON falls through safely to fallbackEnv
    }
  }

  if (typeof fallbackEnv === 'string' && fallbackEnv.trim().length > 0) {
    return fallbackEnv.trim()
  }
  return null
}

/**
 * Emit minimal structured server-side diagnostics without ever logging secrets,
 * passwords, JWTs, bearer tokens, emails, or service-role credentials.
 */
export function logServerDiagnostic(scope, err, meta = {}) {
  const safeMeta = {}
  for (const [k, v] of Object.entries(meta || {})) {
    if (/(token|secret|password|key|email|auth|bearer)/i.test(k)) continue
    safeMeta[k] = v
  }
  const errCode = typeof err?.code === 'string' || typeof err?.code === 'number' ? String(err.code) : undefined
  const errStatus = typeof err?.status === 'number' ? err.status : undefined
  console.error(`[APEX Edge:${scope}]`, {
    ...(errCode ? { code: errCode } : {}),
    ...(errStatus ? { status: errStatus } : {}),
    ...safeMeta,
  })
}

/**
 * Determine whether an `admin_sessions` row represents an active read-only
 * View As Agent impersonation session.
 */
export function isActiveImpersonationRow(sess, nowMs = Date.now()) {
  if (!sess) return false
  const viewingAsId = sess.viewing_as_id || sess.viewingAs
  if (!viewingAsId || sess.is_read_only === false) return false
  if (sess.expires_at) {
    const expMs = Date.parse(sess.expires_at)
    if (!Number.isNaN(expMs) && expMs <= nowMs) return false
  }
  return true
}

/**
 * Authenticate the incoming request via Supabase Auth and resolve the caller's
 * authoritative profile & privilege flags strictly from trusted database records.
 */
export async function authenticateCaller(req, { authClient, serviceClient, nowMs = Date.now() }) {
  const token = extractBearerToken(req)
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Authentication required. Missing or malformed Bearer token.',
      code: 'UNAUTHENTICATED',
    }
  }

  let authUser = null
  try {
    const { data, error } = await authClient.auth.getUser(token)
    if (error || !data?.user?.id) {
      return {
        ok: false,
        status: 401,
        error: 'Your session is invalid or has expired. Please sign in again.',
        code: 'INVALID_TOKEN',
      }
    }
    authUser = data.user
  } catch {
    return {
      ok: false,
      status: 401,
      error: 'Unable to verify authentication session. Please sign in again.',
      code: 'AUTH_VERIFICATION_FAILED',
    }
  }

  // Load authoritative profile from trusted DB (never from client payload)
  const { data: profile, error: profErr } = await serviceClient
    .from('profiles')
    .select('id, name, email, sponsor_code, rank, role, status, is_admin, is_super_admin, branch_id')
    .eq('id', authUser.id)
    .maybeSingle()

  if (profErr) {
    logServerDiagnostic('authenticate-caller:profile-lookup', profErr)
    return {
      ok: false,
      status: 500,
      error: 'Unable to verify account authorization. Please try again.',
      code: 'PROFILE_LOOKUP_FAILED',
    }
  }

  if (!profile) {
    return {
      ok: false,
      status: 403,
      error: 'Unauthorized: authenticated user does not have an active APEX profile.',
      code: 'PROFILE_NOT_FOUND',
    }
  }

  const normalizedStatus = String(profile.status || '').trim().toLowerCase()
  if (normalizedStatus !== 'active') {
    return {
      ok: false,
      status: 403,
      error: 'Unauthorized: inactive accounts cannot perform privileged operations.',
      code: 'INACTIVE_ACCOUNT',
    }
  }

  // Derive privilege flags strictly from trusted DB profile (never from client payload)
  const roleLower = String(profile.role || '').trim().toLowerCase()
  const isSuperAdmin = profile.is_super_admin === true || roleLower === 'super_admin'
  const isAdmin = isSuperAdmin || profile.is_admin === true || roleLower === 'admin'
  const rank = Number(profile.rank || 0)

  // Check active read-only View As Agent impersonation session.
  // Queries full row array (avoiding `.maybeSingle()` multi-row PGRST116 ambiguity),
  // inspects `{ data, error }` explicitly, and fails closed for Admin accounts.
  try {
    const { data: adminSessRows, error: adminSessErr } = await serviceClient
      .from('admin_sessions')
      .select('admin_id, viewing_as_id, is_read_only, expires_at')
      .eq('admin_id', profile.id)

    if (adminSessErr || !Array.isArray(adminSessRows)) {
      logServerDiagnostic('authenticate-caller:admin-sessions-lookup', adminSessErr || { code: 'INVALID_SESSION_RESULT' })
      if (isAdmin) {
        return {
          ok: false,
          status: 500,
          error: 'Unable to verify active admin session state. Please try again.',
          code: 'SESSION_STATE_CHECK_FAILED',
        }
      }
    } else if (adminSessRows.some((row) => isActiveImpersonationRow(row, nowMs))) {
      return {
        ok: false,
        status: 403,
        error: 'READ-ONLY: Privileged write operations are disabled in View As Agent mode.',
        code: 'IMPERSONATION_READ_ONLY',
      }
    } else if (isAdmin && adminSessRows.length > 1) {
      logServerDiagnostic('authenticate-caller:admin-sessions-multiple', { code: 'MULTIPLE_ADMIN_SESSIONS' }, {
        rowCount: adminSessRows.length,
      })
      return {
        ok: false,
        status: 500,
        error: 'Unable to verify active admin session state. Please try again.',
        code: 'SESSION_STATE_AMBIGUOUS',
      }
    }
  } catch (err) {
    logServerDiagnostic('authenticate-caller:admin-sessions-exception', err)
    if (isAdmin) {
      return {
        ok: false,
        status: 500,
        error: 'Unable to verify active admin session state. Please try again.',
        code: 'SESSION_STATE_CHECK_FAILED',
      }
    }
  }

  return {
    ok: true,
    caller: {
      id: profile.id,
      name: profile.name || '',
      email: profile.email || authUser.email || '',
      sponsorCode: profile.sponsor_code || null,
      rank,
      role: roleLower || 'agent',
      status: normalizedStatus,
      isAdmin,
      isSuperAdmin,
      branchId: profile.branch_id || null,
    },
  }
}

/**
 * In-memory short-TTL idempotency & duplicate-submission guard scoped per caller.
 * Prevents duplicate concurrent requests on double-click or network retries.
 */
export function createIdempotencyStore({ ttlMs = 120_000, maxEntries = 500 } = {}) {
  const entries = new Map()

  function prune(nowMs) {
    if (entries.size <= maxEntries) {
      for (const [key, item] of entries.entries()) {
        if (nowMs - item.createdAt > ttlMs) entries.delete(key)
      }
      return
    }
    for (const [key, item] of entries.entries()) {
      if (nowMs - item.createdAt > ttlMs || entries.size > maxEntries) {
        entries.delete(key)
      }
    }
  }

  return {
    acquire(callerId, rawKey, nowMs = Date.now()) {
      const cleanKey = typeof rawKey === 'string' ? rawKey.trim() : ''
      if (!cleanKey) return { state: 'untracked' }
      prune(nowMs)
      const scopedKey = `${callerId}:${cleanKey}`
      const existing = entries.get(scopedKey)
      if (existing) {
        if (existing.status === 'pending') {
          return { state: 'in_flight' }
        }
        if (existing.status === 'completed' && nowMs - existing.createdAt <= ttlMs) {
          return { state: 'completed', response: existing.response }
        }
      }
      entries.set(scopedKey, { status: 'pending', createdAt: nowMs })
      return {
        state: 'acquired',
        complete(response) {
          entries.set(scopedKey, { status: 'completed', createdAt: nowMs, response })
        },
        release() {
          entries.delete(scopedKey)
        },
      }
    },
    clear() {
      entries.clear()
    },
  }
}
