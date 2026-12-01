// ============================================================================
// Supabase Edge Function: update-member-email
// ----------------------------------------------------------------------------
// Secure server-side privileged member email update endpoint (Admin/Super Admin).
// Uses SUPABASE_SERVICE_ROLE_KEY exclusively inside the Edge Function runtime.
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2'
import { buildCorsHeaders, jsonResponse } from '../_shared/security.js'
import { handleUpdateMemberEmailRequest } from '../_shared/updateMemberEmailHandler.js'

Deno.serve(async (req: Request): Promise<Response> => {
  const allowedOrigins = Deno.env.get('APEX_ALLOWED_ORIGIN') ?? ''
  const corsHeaders = buildCorsHeaders(req, allowedOrigins)

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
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

  const authClient = createClient(supabaseUrl, supabaseAnonKey, clientOptions)
  const serviceClient = createClient(supabaseUrl, supabaseServiceRoleKey, clientOptions)

  return handleUpdateMemberEmailRequest(req, {
    authClient,
    serviceClient,
    allowedOrigins,
  })
})
