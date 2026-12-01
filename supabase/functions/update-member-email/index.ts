// ============================================================================
// Supabase Edge Function: update-member-email
// ----------------------------------------------------------------------------
// Secure server-side privileged member email update endpoint (Admin/Super Admin).
// Resolves modern server-side `SUPABASE_SECRET_KEYS` / `SUPABASE_PUBLISHABLE_KEYS`
// (with transition fallback to legacy env vars) exclusively inside the Edge runtime.
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2'
import { buildCorsHeaders, jsonResponse, resolveEdgeRuntimeKey } from '../_shared/security.js'
import { handleUpdateMemberEmailRequest } from '../_shared/updateMemberEmailHandler.js'

Deno.serve(async (req: Request): Promise<Response> => {
  const allowedOrigins = Deno.env.get('APEX_ALLOWED_ORIGIN') ?? ''
  const corsHeaders = buildCorsHeaders(req, allowedOrigins)

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabasePublishableKey = resolveEdgeRuntimeKey(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS'), {
    prefix: 'sb_publishable_',
    fallbackEnv: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
  })
  const supabaseSecretKey = resolveEdgeRuntimeKey(Deno.env.get('SUPABASE_SECRET_KEYS'), {
    prefix: 'sb_secret_',
    fallbackEnv: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  })

  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return jsonResponse(
      { error: 'Server authentication service is not properly configured.', code: 'SERVER_CONFIG_ERROR' },
      500,
      corsHeaders
    )
  }

  const clientOptions = {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }

  const authClient = createClient(supabaseUrl, supabasePublishableKey, clientOptions)
  const serviceClient = createClient(supabaseUrl, supabaseSecretKey, clientOptions)

  return handleUpdateMemberEmailRequest(req, {
    authClient,
    serviceClient,
    allowedOrigins,
  })
})
