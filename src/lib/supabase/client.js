// ============================================================================
// APEX Supabase Client Module (Browser — Public Anon Key Only)
// ----------------------------------------------------------------------------
// Uses ONLY the public ANON/publishable key. Privileged operations (such as
// member provisioning and email updates) run exclusively inside authenticated
// server-side Supabase Edge Functions with server-managed credentials.
// ============================================================================

import { createClient } from '@supabase/supabase-js'

const supabaseUrl = (
  import.meta.env?.VITE_SUPABASE_URL ||
  import.meta.env?.SUPABASE_URL ||
  'https://qiqjclgmetycxfjeozvm.supabase.co'
).replace(/\/rest\/v1\/?$/, '')

const supabaseAnonKey =
  import.meta.env?.VITE_SUPABASE_ANON_KEY ||
  import.meta.env?.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFpcWpjbGdtZXR5Y3hmamVvenZtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk5ODk2MzQsImV4cCI6MjEwNTU2NTYzNH0.oXF7QxSeMp_UInYXNGEnYykLe4esb3RjC6dFBvQZuVk'

if (!supabaseAnonKey) {
  console.warn('[Supabase Client] Missing Supabase Public ANON Key in environment.')
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
})

export default supabase
