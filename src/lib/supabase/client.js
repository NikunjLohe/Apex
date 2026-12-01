// ============================================================================
// APEX Supabase Client Module (Browser — Modern Publishable Key Only)
// ----------------------------------------------------------------------------
// Uses ONLY the public Supabase publishable key (`sb_publishable_...`).
// Privileged operations (member provisioning and email updates) run exclusively
// inside authenticated server-side Supabase Edge Functions.
// ============================================================================

import { createClient } from '@supabase/supabase-js'

const supabaseUrl = (
  import.meta.env?.VITE_SUPABASE_URL ||
  import.meta.env?.SUPABASE_URL ||
  'https://qiqjclgmetycxfjeozvm.supabase.co'
).replace(/\/rest\/v1\/?$/, '')

const supabasePublishableKey =
  import.meta.env?.VITE_SUPABASE_PUBLISHABLE_KEY ||
  import.meta.env?.VITE_SUPABASE_ANON_KEY ||
  import.meta.env?.SUPABASE_PUBLISHABLE_KEY ||
  import.meta.env?.SUPABASE_ANON_KEY ||
  'sb_publishable_Y0QbOUzpJ3_ynG9mDCfn0Q_YuaMPEh2'

if (!supabasePublishableKey) {
  console.warn('[Supabase Client] Missing Supabase Publishable Key in environment.')
}

export const supabase = createClient(supabaseUrl, supabasePublishableKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
})

export default supabase
