-- ============================================================================
-- APEX PERFORMANCE PORTAL — RLS, GRANTS, PROFILE GUARD & FINANCIAL RPC HARDENING
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-01 (IST)
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Purpose:
--   1. Harden role-check helpers (`is_admin`, `is_super_admin`, `is_impersonating`)
--      so deactivated/inactive accounts NEVER retain privileges and search_path
--      is pinned safely.
--   2. Close live unauthenticated (`anon`) and cross-tree exposures on:
--        - `get_downline(uuid)` (enforce auth + hierarchy boundaries + cycle guard)
--        - 5 internal SECURITY DEFINER MFA helpers & trigger functions
--        - legacy `get_next_sm_agent_code()` and `get_next_kb_agent_code()`
--        - `public.counters` and `public.commission_master`
--        - overbroad `anon` / `TRUNCATE` / `TRIGGER` / `REFERENCES` table grants
--   3. Preserve existing legitimate RLS policies while adding missing least-
--      privilege RLS policies required after removing client-side `adminSupabase`:
--        - Financial SELECT-only policies (`payments`, `receipts`,
--          `commission_ledger`, `payouts`) — ZERO direct client write access.
--        - `profiles` Admin SELECT + guarded UPDATE policies + BEFORE UPDATE
--          privilege-escalation protection trigger.
--        - `customers` UPDATE (owner/admin), `policies` Admin UPDATE.
--        - `branches`, `system_summaries`, `plans_master`, `commission_master`
--          (authenticated SELECT, active Admin/Super Admin writes).
--        - `audit_logs` (active Admin SELECT, append-only authenticated INSERT).
--   4. Harden `record_payment_and_commission` (caller active-status & hierarchy
--      ownership validation, server-side amount validation against policy record,
--      duplicate installment guard, IST period & RD active policy-year parity).
--   5. Add transactional, atomic, idempotent Admin-only financial RPCs:
--        - `reverse_payment_admin(p_payment_id, p_reason)`
--        - `update_payout_status_admin(p_payout_id, p_next_status, p_notes)`
--
-- Strictly Additive & Data-Safe:
--   - Modifies ZERO production data rows (preserves APEX001, Swami 1–Swami 6,
--     PD64226 + paid payout, commission_master, plans_master, counters,
--     audit_logs, agent_jj_code_seq, MFA records, CMD records).
--   - Does NOT consume JJ00001.
--   - Does NOT modify paid-payout immutability, MFA, CMD, or JJ triggers.
-- ============================================================================

BEGIN;

-- ============================================================================
-- SECTION 1: HARDEN ROLE & IMPERSONATION HELPERS (LIVE DB STATE, ACTIVE ONLY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_is_adm BOOLEAN := FALSE;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT (
        COALESCE(is_admin, FALSE)
        OR COALESCE(is_super_admin, FALSE)
        OR LOWER(COALESCE(role::TEXT, '')) IN ('admin', 'super_admin')
    )
    INTO v_is_adm
    FROM public.profiles
    WHERE id = auth.uid()
      AND LOWER(COALESCE(status::TEXT, '')) = 'active';

    RETURN COALESCE(v_is_adm, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_is_sa BOOLEAN := FALSE;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT (
        COALESCE(is_super_admin, FALSE)
        OR LOWER(COALESCE(role::TEXT, '')) = 'super_admin'
    )
    INTO v_is_sa
    FROM public.profiles
    WHERE id = auth.uid()
      AND LOWER(COALESCE(status::TEXT, '')) = 'active';

    RETURN COALESCE(v_is_sa, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION public.is_impersonating()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.admin_sessions
        WHERE admin_id = auth.uid()
          AND viewing_as_id IS NOT NULL
          AND is_read_only = TRUE
          AND (expires_at IS NULL OR expires_at > TIMEZONE('utc', NOW()))
    );
END;
$$;

-- Non-throwing active-account helper safe for use inside RLS policies
CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = auth.uid()
          AND LOWER(COALESCE(p.status::TEXT, '')) = 'active'
    );
END;
$$;

-- Non-throwing downline membership helper safe for RLS SELECT policies
-- (never raises 42501 for inactive accounts; returns FALSE instead)
CREATE OR REPLACE FUNCTION public.is_in_my_downline(p_target_agent_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := auth.uid();
BEGIN
    IF v_caller IS NULL OR p_target_agent_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF NOT public.is_active_user() THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        WITH RECURSIVE my_tree AS (
            SELECT p.id, ARRAY[v_caller, p.id] AS visited
            FROM public.profiles p
            WHERE p.sponsor_id = v_caller

            UNION ALL

            SELECT p.id, mt.visited || p.id
            FROM public.profiles p
            INNER JOIN my_tree mt ON p.sponsor_id = mt.id
            WHERE NOT (p.id = ANY(mt.visited))
        )
        SELECT 1 FROM my_tree WHERE my_tree.id = p_target_agent_id
    );
END;
$$;

-- ============================================================================
-- SECTION 2: HARDEN `get_downline(uuid)` (CLOSE ANON & CROSS-TREE EXPOSURE)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_downline(p_agent_id UUID)
RETURNS TABLE(id UUID, name TEXT, sponsor_code TEXT, rank INTEGER, depth INTEGER)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_role TEXT := COALESCE(auth.role(), '');
    v_is_admin BOOLEAN := FALSE;
    v_caller_active BOOLEAN := FALSE;
    v_in_caller_tree BOOLEAN := FALSE;
BEGIN
    IF p_agent_id IS NULL THEN
        RETURN;
    END IF;

    IF v_role <> 'service_role' THEN
        IF v_caller IS NULL THEN
            RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
        END IF;

        SELECT EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = v_caller
              AND LOWER(COALESCE(p.status::TEXT, '')) = 'active'
        )
        INTO v_caller_active;

        IF NOT v_caller_active THEN
            RAISE EXCEPTION 'Unauthorized: inactive accounts cannot access downline hierarchy'
                USING ERRCODE = '42501';
        END IF;

        v_is_admin := COALESCE(public.is_admin(), FALSE) OR COALESCE(public.is_super_admin(), FALSE);

        IF NOT v_is_admin AND p_agent_id <> v_caller THEN
            WITH RECURSIVE caller_tree AS (
                SELECT p.id, ARRAY[p.id] AS visited
                FROM public.profiles p
                WHERE p.sponsor_id = v_caller
                UNION ALL
                SELECT p.id, ct.visited || p.id
                FROM public.profiles p
                INNER JOIN caller_tree ct ON p.sponsor_id = ct.id
                WHERE NOT (p.id = ANY(ct.visited))
            )
            SELECT EXISTS (SELECT 1 FROM caller_tree WHERE caller_tree.id = p_agent_id)
            INTO v_in_caller_tree;

            IF NOT v_in_caller_tree THEN
                RAISE EXCEPTION 'Unauthorized: agent % is outside your hierarchy scope', p_agent_id
                    USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    RETURN QUERY
    WITH RECURSIVE downline AS (
        SELECT
            p.id,
            p.name::TEXT,
            p.sponsor_code::TEXT,
            p.rank,
            1 AS depth,
            ARRAY[p_agent_id, p.id] AS visited
        FROM public.profiles p
        WHERE p.sponsor_id = p_agent_id

        UNION ALL

        SELECT
            p.id,
            p.name::TEXT,
            p.sponsor_code::TEXT,
            p.rank,
            d.depth + 1,
            d.visited || p.id
        FROM public.profiles p
        INNER JOIN downline d ON p.sponsor_id = d.id
        WHERE NOT (p.id = ANY(d.visited))
    )
    SELECT d.id, d.name, d.sponsor_code, d.rank, d.depth
    FROM downline d;
END;
$$;

-- ============================================================================
-- SECTION 3: PROFILE PRIVILEGE-ESCALATION PROTECTION TRIGGER
-- ============================================================================

CREATE OR REPLACE FUNCTION public.trg_profiles_protect_privileged_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_role TEXT := COALESCE(auth.role(), '');
    v_is_sa BOOLEAN := FALSE;
    v_is_adm BOOLEAN := FALSE;
    v_sponsor RECORD;
    v_creates_cycle BOOLEAN := FALSE;
    v_norm_role TEXT;
BEGIN
    -- Trusted server-side Edge Functions (service_role) and superuser SQL Editor
    IF v_role = 'service_role'
       OR (v_caller IS NULL AND v_role = '' AND session_user IN ('postgres', 'supabase_admin')) THEN
        RETURN NEW;
    END IF;

    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Authentication required to update profiles' USING ERRCODE = '42501';
    END IF;

    IF public.is_impersonating() THEN
        RAISE EXCEPTION 'READ-ONLY: Profile modifications are blocked during View-As-Agent impersonation'
            USING ERRCODE = '42501';
    END IF;

    v_is_sa := COALESCE(public.is_super_admin(), FALSE);
    v_is_adm := v_is_sa OR COALESCE(public.is_admin(), FALSE);

    -- Direct browser updates may NEVER mutate immutable identity/auth-synced or computed volume columns
    IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'Profile ID is immutable' USING ERRCODE = '42501';
    END IF;

    IF NEW.email IS DISTINCT FROM OLD.email THEN
        RAISE EXCEPTION 'Email updates must be executed through the secure update-member-email service'
            USING ERRCODE = '42501';
    END IF;

    IF NEW.sponsor_code IS DISTINCT FROM OLD.sponsor_code THEN
        RAISE EXCEPTION 'Agent ID (sponsor_code) cannot be modified directly' USING ERRCODE = '42501';
    END IF;

    IF NEW.firebase_uid IS DISTINCT FROM OLD.firebase_uid THEN
        RAISE EXCEPTION 'Legacy account identifier cannot be modified' USING ERRCODE = '42501';
    END IF;

    IF NEW.business_volume IS DISTINCT FROM OLD.business_volume
       OR NEW.accumulated_volume IS DISTINCT FROM OLD.accumulated_volume THEN
        RAISE EXCEPTION 'Unauthorized: business volume metrics cannot be modified directly'
            USING ERRCODE = '42501';
    END IF;

    -- Non-admin agents: may update ONLY their own active non-privileged profile fields
    IF NOT v_is_adm THEN
        IF OLD.id <> v_caller THEN
            RAISE EXCEPTION 'Unauthorized: you can only update your own profile' USING ERRCODE = '42501';
        END IF;

        IF LOWER(COALESCE(OLD.status::TEXT, '')) <> 'active' THEN
            RAISE EXCEPTION 'Unauthorized: inactive accounts cannot modify profile records' USING ERRCODE = '42501';
        END IF;

        IF NEW.rank IS DISTINCT FROM OLD.rank
           OR NEW.role IS DISTINCT FROM OLD.role
           OR NEW.is_admin IS DISTINCT FROM OLD.is_admin
           OR NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin
           OR NEW.status IS DISTINCT FROM OLD.status
           OR NEW.sponsor_id IS DISTINCT FROM OLD.sponsor_id
           OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
           OR NEW.promoted_at IS DISTINCT FROM OLD.promoted_at THEN
            RAISE EXCEPTION 'Unauthorized: cannot modify privileged account fields (rank, role, status, sponsor, or admin flags)'
                USING ERRCODE = '42501';
        END IF;

        NEW.updated_at := TIMEZONE('utc', NOW());
        RETURN NEW;
    END IF;

    -- Regular Admins (non-Super Admin): cannot touch Super Admin accounts or grant/revoke admin/role flags
    IF NOT v_is_sa THEN
        IF COALESCE(OLD.is_super_admin, FALSE)
           OR LOWER(COALESCE(OLD.role::TEXT, '')) = 'super_admin' THEN
            RAISE EXCEPTION 'Unauthorized: only a Super Admin can modify a Super Admin profile'
                USING ERRCODE = '42501';
        END IF;

        IF NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin
           OR COALESCE(NEW.is_super_admin, FALSE) = TRUE
           OR LOWER(COALESCE(NEW.role::TEXT, '')) = 'super_admin' THEN
            RAISE EXCEPTION 'Unauthorized: only a Super Admin can grant or revoke Super Admin privileges'
                USING ERRCODE = '42501';
        END IF;

        IF NEW.is_admin IS DISTINCT FROM OLD.is_admin
           OR NEW.role IS DISTINCT FROM OLD.role THEN
            RAISE EXCEPTION 'Unauthorized: only a Super Admin can grant or revoke Admin roles'
                USING ERRCODE = '42501';
        END IF;
    ELSE
        -- Bidirectional normalization of Super Admin / Admin / Role flags
        IF NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin THEN
            IF COALESCE(NEW.is_super_admin, FALSE) = TRUE THEN
                NEW.is_admin := TRUE;
                NEW.role := 'super_admin';
            ELSIF LOWER(COALESCE(NEW.role::TEXT, '')) = 'super_admin' THEN
                NEW.role := CASE WHEN COALESCE(NEW.is_admin, FALSE) THEN 'admin' ELSE 'agent' END;
            END IF;
        ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
            v_norm_role := LOWER(BTRIM(COALESCE(NEW.role::TEXT, 'agent')));
            IF v_norm_role = 'super_admin' THEN
                NEW.role := 'super_admin';
                NEW.is_super_admin := TRUE;
                NEW.is_admin := TRUE;
            ELSIF v_norm_role = 'admin' THEN
                NEW.role := 'admin';
                NEW.is_super_admin := FALSE;
                NEW.is_admin := TRUE;
            ELSIF v_norm_role = 'agent' THEN
                NEW.role := 'agent';
                NEW.is_super_admin := FALSE;
                NEW.is_admin := FALSE;
            ELSE
                RAISE EXCEPTION 'Invalid role: %. Allowed roles are agent, admin, or super_admin', NEW.role
                    USING ERRCODE = '22000';
            END IF;
        ELSIF NEW.is_admin IS DISTINCT FROM OLD.is_admin THEN
            IF COALESCE(NEW.is_admin, FALSE) = TRUE AND NOT COALESCE(NEW.is_super_admin, FALSE) THEN
                NEW.role := 'admin';
            ELSIF COALESCE(NEW.is_admin, FALSE) = FALSE
                  AND NOT COALESCE(NEW.is_super_admin, FALSE)
                  AND LOWER(COALESCE(NEW.role::TEXT, '')) = 'admin' THEN
                NEW.role := 'agent';
            END IF;
        END IF;

        -- Prevent a Super Admin from accidentally locking out their own Super Admin access
        IF OLD.id = v_caller THEN
            IF COALESCE(NEW.is_super_admin, FALSE) = FALSE
               OR LOWER(COALESCE(NEW.role::TEXT, '')) <> 'super_admin'
               OR LOWER(COALESCE(NEW.status::TEXT, '')) <> 'active' THEN
                RAISE EXCEPTION 'Cannot revoke your own Super Admin status or deactivate your own account'
                    USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    -- Enforce valid rank range on Admin rank updates
    IF NEW.rank IS DISTINCT FROM OLD.rank THEN
        IF NEW.rank IS NULL OR NEW.rank < 1 OR NEW.rank > 18 THEN
            RAISE EXCEPTION 'Invalid rank: must be between 1 and 18' USING ERRCODE = '22000';
        END IF;
        NEW.promoted_at := TIMEZONE('utc', NOW());
    END IF;

    -- Enforce sponsor hierarchy integrity on sponsor reassignment
    -- (no self-sponsorship, no cycles, sponsor exists, and sponsor rank > agent rank;
    --  rank-only promotions via Promotions.jsx without changing sponsor_id remain allowed
    --  and are handled by equal/lower-rank skip logic in the commission engine)
    IF NEW.sponsor_id IS NOT NULL AND NEW.sponsor_id IS DISTINCT FROM OLD.sponsor_id THEN
        IF NEW.sponsor_id = OLD.id THEN
            RAISE EXCEPTION 'Hierarchy violation: an agent cannot sponsor themselves' USING ERRCODE = '22000';
        END IF;

        SELECT id, rank, is_super_admin
        INTO v_sponsor
        FROM public.profiles
        WHERE id = NEW.sponsor_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Invalid sponsor_id: sponsor profile does not exist' USING ERRCODE = '22000';
        END IF;

        IF NOT COALESCE(v_sponsor.is_super_admin, FALSE)
           AND COALESCE(NEW.rank, 1) >= COALESCE(v_sponsor.rank, 1) THEN
            RAISE EXCEPTION 'Hierarchy violation: agent rank (%) must be strictly lower than sponsor rank (%)',
                NEW.rank, v_sponsor.rank
                USING ERRCODE = '22000';
        END IF;

        WITH RECURSIVE descendants AS (
            SELECT p.id, ARRAY[OLD.id, p.id] AS visited
            FROM public.profiles p
            WHERE p.sponsor_id = OLD.id
            UNION ALL
            SELECT p.id, d.visited || p.id
            FROM public.profiles p
            INNER JOIN descendants d ON p.sponsor_id = d.id
            WHERE NOT (p.id = ANY(d.visited))
        )
        SELECT EXISTS (SELECT 1 FROM descendants WHERE descendants.id = NEW.sponsor_id)
        INTO v_creates_cycle;

        IF v_creates_cycle THEN
            RAISE EXCEPTION 'Hierarchy violation: assigning sponsor % would create a sponsorship cycle', NEW.sponsor_id
                USING ERRCODE = '22000';
        END IF;
    END IF;

    NEW.updated_at := TIMEZONE('utc', NOW());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_protect_privileged ON public.profiles;
CREATE TRIGGER trg_profiles_protect_privileged
BEFORE UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.trg_profiles_protect_privileged_fields();

-- Anti-spoofing BEFORE INSERT trigger on `public.audit_logs`
-- Stamps authoritative `performed_by` and `performed_by_email` for browser inserts
-- so `audit.js:logAction()` works safely without allowing actor/email spoofing.
CREATE OR REPLACE FUNCTION public.trg_audit_logs_enforce_actor()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_role TEXT := COALESCE(auth.role(), '');
    v_actor_email TEXT;
    v_actor_status TEXT;
BEGIN
    IF v_role = 'service_role'
       OR current_setting('apex.in_trusted_rpc', true) = '1'
       OR (v_caller IS NULL AND v_role = '' AND session_user IN ('postgres', 'supabase_admin')) THEN
        RETURN NEW;
    END IF;

    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Authentication required to write audit logs' USING ERRCODE = '42501';
    END IF;

    SELECT email, LOWER(COALESCE(status::TEXT, ''))
    INTO v_actor_email, v_actor_status
    FROM public.profiles
    WHERE id = v_caller;

    IF v_actor_status IS NULL OR v_actor_status <> 'active' THEN
        RAISE EXCEPTION 'Unauthorized: inactive accounts cannot write audit logs' USING ERRCODE = '42501';
    END IF;

    NEW.performed_by := v_caller;
    NEW.performed_by_email := v_actor_email;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_actor_guard ON public.audit_logs;
CREATE TRIGGER trg_audit_logs_actor_guard
BEFORE INSERT ON public.audit_logs
FOR EACH ROW
EXECUTE FUNCTION public.trg_audit_logs_enforce_actor();

-- ============================================================================
-- SECTION 4: HARDENED TRANSACTIONAL FINANCIAL RPCs
--   4A. `record_payment_and_commission` (exact existing signature preserved)
--   4B. `reverse_payment_admin`
--   4C. `update_payout_status_admin`
-- ============================================================================

CREATE OR REPLACE FUNCTION public.record_payment_and_commission(
    p_policy_id UUID,
    p_amount NUMERIC,
    p_payment_mode CHARACTER VARYING,
    p_transaction_ref CHARACTER VARYING DEFAULT NULL::CHARACTER VARYING,
    p_cheque_number CHARACTER VARYING DEFAULT NULL::CHARACTER VARYING,
    p_bank_name CHARACTER VARYING DEFAULT NULL::CHARACTER VARYING,
    p_notes TEXT DEFAULT NULL::TEXT,
    p_paid_date TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::TEXT, now())
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller_id UUID;
    v_caller_active BOOLEAN := FALSE;
    v_is_admin BOOLEAN := FALSE;
    v_is_authorized BOOLEAN := FALSE;
    v_policy RECORD;
    v_customer RECORD;
    v_seller RECORD;
    v_payment_id UUID;
    v_receipt_id UUID;
    v_receipt_number VARCHAR(50);
    v_installment_number INT;
    v_total_installments INT;
    v_expected_amount NUMERIC(14,2);
    v_validated_amount NUMERIC(14,2);
    v_clean_mode VARCHAR(30);
    v_effective_ref VARCHAR(255);
    v_effective_paid_date TIMESTAMP WITH TIME ZONE;
    v_paid_ist TIMESTAMP;
    v_new_total_paid NUMERIC(14,2);
    v_reached_maturity BOOLEAN;
    v_next_due TIMESTAMP WITH TIME ZONE;
    v_is_rd BOOLEAN;
    v_is_pension BOOLEAN;
    v_comm_base NUMERIC(14,2);
    v_policy_year INT;
    v_term_years INT;
    v_month INT;
    v_year INT;

    -- Commission calculation vars (preserves exact differential + compression rules)
    v_curr_agent RECORD;
    v_curr_agent_id UUID;
    v_visited_agents UUID[] := ARRAY[]::UUID[];
    v_curr_rank INT;
    v_curr_rank_code VARCHAR(10);
    v_highest_rank_paid INT := 0;
    v_highest_rate_paid NUMERIC(10,6) := 0;
    v_total_allocated_rate NUMERIC(10,6) := 0;
    v_max_pool NUMERIC(10,6) := 0;
    v_gap_ranks_absorbed INT[];
    v_rank_rate NUMERIC(10,6);
    v_effective_rate NUMERIC(10,6);
    v_effective_pct NUMERIC(6,4);
    v_effective_amt NUMERIC(14,2);
    v_is_seller BOOLEAN;
    v_has_compression BOOLEAN;
    v_reason TEXT;
    v_comm_entries_count INT := 0;

    v_rank_codes CONSTANT VARCHAR(10)[] := ARRAY[
        'AO','AM','ADM','DM','SDM','CM','AGM','GM','ZM',
        'ED','SED','MD','CMD','AVP','VP','SVP','EVP','MGD'
    ];
BEGIN
    -- 1. Strict Authentication, Active Account & Impersonation Checks
    v_caller_id := auth.uid();
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request' USING ERRCODE = '42501';
    END IF;

    IF public.is_impersonating() THEN
        RAISE EXCEPTION 'Financial mutations are strictly blocked during View-As-Agent impersonation'
            USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = v_caller_id
          AND LOWER(COALESCE(p.status::TEXT, '')) = 'active'
    )
    INTO v_caller_active;

    IF NOT v_caller_active THEN
        RAISE EXCEPTION 'Unauthorized: inactive accounts cannot record payments'
            USING ERRCODE = '42501';
    END IF;

    v_is_admin := COALESCE(public.is_admin(), FALSE) OR COALESCE(public.is_super_admin(), FALSE);

    -- 2. Lock & Validate Policy Record
    IF p_policy_id IS NULL THEN
        RAISE EXCEPTION 'Policy ID is required' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO v_policy FROM public.policies WHERE id = p_policy_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Policy not found: %', p_policy_id USING ERRCODE = 'P0002';
    END IF;

    -- 3. Ownership / Hierarchy Authorization (never trust frontend-supplied agent IDs)
    IF v_is_admin OR v_policy.agent_id = v_caller_id THEN
        v_is_authorized := TRUE;
    ELSE
        SELECT EXISTS (
            SELECT 1 FROM public.get_downline(v_caller_id) d WHERE d.id = v_policy.agent_id
        )
        INTO v_is_authorized;
    END IF;

    IF NOT v_is_authorized THEN
        RAISE EXCEPTION 'Unauthorized: you can only record payments for your own or downline policies'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_customer FROM public.customers WHERE id = v_policy.customer_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated customer not found for policy %', v_policy.policy_number
            USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_seller FROM public.profiles WHERE id = v_policy.agent_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Servicing agent profile not found for policy %', v_policy.policy_number
            USING ERRCODE = 'P0002';
    END IF;

    -- 4. Validate Policy Status, Mode, Paid Date & Amount Against DB Policy Record
    IF LOWER(COALESCE(v_policy.status::TEXT, '')) <> 'active' THEN
        RAISE EXCEPTION 'Policy % is not active (current status: %)', v_policy.policy_number, v_policy.status
            USING ERRCODE = '22000';
    END IF;

    v_clean_mode := REGEXP_REPLACE(LOWER(BTRIM(COALESCE(p_payment_mode, ''))), '[\s\-]+', '_', 'g');
    IF v_clean_mode NOT IN ('cash', 'upi', 'bank_transfer', 'neft', 'rtgs', 'imps', 'cheque', 'card', 'online', 'dd') THEN
        RAISE EXCEPTION 'Invalid payment mode: %', p_payment_mode USING ERRCODE = '22000';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Payment amount must be greater than zero' USING ERRCODE = '22000';
    END IF;

    v_is_rd := (UPPER(COALESCE(v_policy.plan_type::TEXT, '')) = 'RD')
               OR (UPPER(COALESCE(v_policy.plan_code, '')) LIKE 'RD%');
    v_is_pension := (UPPER(COALESCE(v_policy.plan_type::TEXT, '')) = 'PENS')
                    OR (UPPER(COALESCE(v_policy.plan_code, '')) LIKE 'PENS%');

    v_total_installments := GREATEST(COALESCE(v_policy.total_installments, 1), 1);

    IF v_is_rd AND COALESCE(v_policy.paid_installments, 0) >= v_total_installments THEN
        RAISE EXCEPTION 'This RD policy has been fully paid.' USING ERRCODE = '22000';
    END IF;
    IF NOT v_is_rd AND COALESCE(v_policy.paid_installments, 0) >= 1 THEN
        RAISE EXCEPTION 'This policy has already been paid.' USING ERRCODE = '22000';
    END IF;

    -- Validate amount against authoritative policy record (no fallback bypass for zero/missing amount)
    IF v_is_rd THEN
        v_expected_amount := ROUND(COALESCE(v_policy.monthly_amount, 0)::NUMERIC, 2);
        IF v_expected_amount <= 0 THEN
            RAISE EXCEPTION 'Policy % does not have a valid configured monthly installment amount', v_policy.policy_number
                USING ERRCODE = '22000';
        END IF;
        IF ABS(ROUND(p_amount::NUMERIC, 2) - v_expected_amount) > 0.01 THEN
            RAISE EXCEPTION 'Invalid RD installment amount for policy %: expected %, received %',
                v_policy.policy_number, v_expected_amount, ROUND(p_amount::NUMERIC, 2)
                USING ERRCODE = '22000';
        END IF;
        v_validated_amount := v_expected_amount;
    ELSE
        v_expected_amount := ROUND(COALESCE(v_policy.fd_amount, 0)::NUMERIC, 2);
        IF v_expected_amount <= 0 THEN
            RAISE EXCEPTION 'Policy % does not have a valid configured deposit amount', v_policy.policy_number
                USING ERRCODE = '22000';
        END IF;
        IF ABS(ROUND(p_amount::NUMERIC, 2) - v_expected_amount) > 0.01 THEN
            RAISE EXCEPTION 'Invalid deposit amount for policy %: expected %, received %',
                v_policy.policy_number, v_expected_amount, ROUND(p_amount::NUMERIC, 2)
                USING ERRCODE = '22000';
        END IF;
        v_validated_amount := v_expected_amount;
    END IF;

    -- 5. Compute Next Installment & Enforce Duplicate Installment Protection
    v_installment_number := COALESCE(v_policy.paid_installments, 0) + 1;

    IF EXISTS (
        SELECT 1
        FROM public.payments pay
        WHERE pay.policy_id = v_policy.id
          AND pay.installment_number = v_installment_number
          AND LOWER(COALESCE(pay.status::TEXT, '')) <> 'reversed'
    ) THEN
        RAISE EXCEPTION 'Installment #% for policy % has already been recorded. Duplicate collection is blocked.',
            v_installment_number, v_policy.policy_number
            USING ERRCODE = '23505';
    END IF;

    v_effective_paid_date := COALESCE(p_paid_date, TIMEZONE('utc', NOW()));
    v_paid_ist := v_effective_paid_date AT TIME ZONE 'Asia/Kolkata';

    v_new_total_paid := ROUND(COALESCE(v_policy.total_paid, 0)::NUMERIC + v_validated_amount, 2);
    v_reached_maturity := (v_installment_number >= v_total_installments);

    IF v_is_rd AND NOT v_reached_maturity THEN
        v_next_due := COALESCE(v_policy.start_date::TIMESTAMP WITH TIME ZONE, v_effective_paid_date) + (v_installment_number * INTERVAL '1 month');
    ELSE
        v_next_due := v_policy.maturity_date;
    END IF;

    v_effective_ref := NULLIF(BTRIM(COALESCE(p_transaction_ref, '')), '');
    IF v_effective_ref IS NULL AND NULLIF(BTRIM(COALESCE(p_cheque_number, '')), '') IS NOT NULL THEN
        v_effective_ref := BTRIM(p_cheque_number)
            || CASE WHEN NULLIF(BTRIM(COALESCE(p_bank_name, '')), '') IS NOT NULL
                    THEN ' (' || BTRIM(p_bank_name) || ')' ELSE '' END;
    ELSIF v_effective_ref IS NULL AND NULLIF(BTRIM(COALESCE(p_notes, '')), '') IS NOT NULL THEN
        v_effective_ref := 'NOTE: ' || LEFT(BTRIM(p_notes), 200);
    END IF;

    -- Generate Receipt & Payment IDs
    v_receipt_number := 'RCP-' || TO_CHAR(v_paid_ist, 'YYYYMMDD') || '-' || UPPER(SUBSTRING(MD5(gen_random_uuid()::TEXT) FROM 1 FOR 6));
    v_payment_id := gen_random_uuid();
    v_receipt_id := gen_random_uuid();

    -- 6. Insert Payment, Receipt & Update Policy Atomically
    INSERT INTO public.payments (
        id, policy_id, customer_id, agent_id, branch_id, installment_number, amount,
        payment_mode, transaction_ref, paid_date, due_date, receipt_number, status
    ) VALUES (
        v_payment_id, v_policy.id, v_policy.customer_id, v_policy.agent_id, v_seller.branch_id,
        v_installment_number, v_validated_amount, v_clean_mode, v_effective_ref,
        v_effective_paid_date, COALESCE(v_policy.next_due_date, v_effective_paid_date),
        v_receipt_number, 'completed'::public.payment_status_enum
    );

    INSERT INTO public.receipts (
        id, payment_id, receipt_number, customer_id, generated_by
    ) VALUES (
        v_receipt_id, v_payment_id, v_receipt_number, v_policy.customer_id, v_caller_id
    );

    UPDATE public.policies SET
        paid_installments = v_installment_number,
        total_paid = v_new_total_paid,
        next_due_date = v_next_due,
        status = CASE WHEN v_reached_maturity THEN 'matured'::public.policy_status_enum ELSE 'active'::public.policy_status_enum END,
        updated_at = TIMEZONE('utc', NOW())
    WHERE id = v_policy.id;

    -- 7. Commission Engine Traversal (Preserves Exact Multi-Year RD Progression, Differential & Compression Rules)
    IF v_is_rd OR v_installment_number = 1 THEN
        v_term_years := COALESCE(v_policy.policy_year, 1);
        IF v_term_years < 1 OR v_term_years > 5 THEN
            RAISE EXCEPTION 'Missing or invalid policyYear (%) for policy %', v_term_years, v_policy.policy_number
                USING ERRCODE = '22000';
        END IF;

        -- RD switches policy_year dynamically by installment (1-12 -> Y1, 13-24 -> Y2, etc., capped at term).
        -- FD & Pension single-deposit plans use their policy term year (v_term_years), matching live
        -- commission_master (Y1=5.0%, Y2=5.5%, Y3=6.0%, Y4=6.5%, Y5=7.0%) and compensation.js.
        IF v_is_rd THEN
            v_policy_year := LEAST(v_term_years, GREATEST(1, CEIL(v_installment_number::NUMERIC / 12.0)::INT));
            v_comm_base := v_validated_amount;
        ELSE
            v_policy_year := v_term_years;
            v_comm_base := v_validated_amount;
        END IF;

        v_month := EXTRACT(MONTH FROM v_paid_ist)::INT;
        v_year := EXTRACT(YEAR FROM v_paid_ist)::INT;

        SELECT COALESCE(SUM(commission_rate), 0) INTO v_max_pool
        FROM public.commission_master
        WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(v_policy.plan_code))
          AND policy_year = v_policy_year;

        -- Safety fallback to policy_year = 1 only if a future non-RD plan has zero configured rows at v_term_years
        IF COALESCE(v_max_pool, 0) = 0 AND NOT v_is_rd AND v_policy_year <> 1 THEN
            v_policy_year := 1;
            SELECT COALESCE(SUM(commission_rate), 0) INTO v_max_pool
            FROM public.commission_master
            WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(v_policy.plan_code))
              AND policy_year = v_policy_year;
        END IF;

        v_curr_agent_id := v_seller.id;

        WHILE v_curr_agent_id IS NOT NULL AND NOT (v_curr_agent_id = ANY(v_visited_agents)) LOOP
            v_visited_agents := ARRAY_APPEND(v_visited_agents, v_curr_agent_id);

            SELECT * INTO v_curr_agent FROM public.profiles WHERE id = v_curr_agent_id;
            IF v_curr_agent.id IS NULL THEN
                EXIT;
            END IF;

            v_curr_rank := COALESCE(v_curr_agent.rank, 1);
            v_curr_rank_code := v_rank_codes[LEAST(GREATEST(v_curr_rank, 1), 18)];

            IF v_curr_rank > v_highest_rank_paid THEN
                v_rank_rate := 0;
                SELECT commission_rate INTO v_rank_rate
                FROM public.commission_master
                WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(v_policy.plan_code))
                  AND policy_year = v_policy_year
                  AND rank_level = v_curr_rank;
                v_rank_rate := COALESCE(v_rank_rate, 0);

                IF v_rank_rate > v_highest_rate_paid THEN
                    v_effective_rate := v_rank_rate - v_highest_rate_paid;

                    IF (v_total_allocated_rate + v_effective_rate) > v_max_pool THEN
                        v_effective_rate := GREATEST(0, v_max_pool - v_total_allocated_rate);
                    END IF;

                    IF v_effective_rate > 0 THEN
                        v_gap_ranks_absorbed := ARRAY[]::INT[];
                        FOR r IN (v_highest_rank_paid + 1)..(v_curr_rank - 1) LOOP
                            v_gap_ranks_absorbed := ARRAY_APPEND(v_gap_ranks_absorbed, r);
                        END LOOP;

                        v_total_allocated_rate := v_total_allocated_rate + v_effective_rate;
                        v_effective_pct := ROUND(v_effective_rate * 100.0, 4);
                        v_effective_amt := ROUND(v_comm_base * v_effective_rate, 2);

                        v_is_seller := (v_curr_agent.id = v_seller.id);
                        v_has_compression := (COALESCE(ARRAY_LENGTH(v_gap_ranks_absorbed, 1), 0) > 0);

                        IF v_is_seller THEN
                            v_reason := v_curr_rank_code || ' Commission (Direct'
                                || CASE WHEN v_has_compression THEN ' + Vacant Lower Ranks' ELSE '' END || ')';
                        ELSE
                            v_reason := v_curr_rank_code || ' Commission (Upline'
                                || CASE WHEN v_has_compression THEN ' + Vacant Upline Ranks' ELSE '' END || ')';
                        END IF;

                        INSERT INTO public.commission_ledger (
                            agent_id, customer_id, policy_id, payment_id, receiving_rank, receiving_rank_code,
                            plan_code, plan_type, policy_year, installment_number, business_amount, percentage, amount,
                            original_rank, original_agent_id, commission_type, compression, compression_reason,
                            compressed_from_ranks, month, year, status
                        ) VALUES (
                            v_curr_agent.id, v_policy.customer_id, v_policy.id, v_payment_id, v_curr_rank, v_curr_rank_code,
                            v_policy.plan_code, v_policy.plan_type, v_policy_year, v_installment_number, v_comm_base,
                            v_effective_pct, v_effective_amt, COALESCE(v_seller.rank, 1), v_seller.id,
                            CASE WHEN v_is_seller THEN 'direct'::public.comm_type_enum ELSE 'upline'::public.comm_type_enum END,
                            COALESCE(v_has_compression, FALSE), v_reason, v_gap_ranks_absorbed, v_month, v_year, 'unpaid'
                        );

                        v_comm_entries_count := v_comm_entries_count + 1;
                        v_highest_rate_paid := v_rank_rate;
                    END IF;
                END IF;

                v_highest_rank_paid := v_curr_rank;
            END IF;

            v_curr_agent_id := v_curr_agent.sponsor_id;
        END LOOP;
    END IF;

    RETURN JSONB_BUILD_OBJECT(
        'success', TRUE,
        'payment_id', v_payment_id,
        'receipt_id', v_receipt_id,
        'receipt_number', v_receipt_number,
        'installment_number', v_installment_number,
        'active_policy_year', COALESCE(v_policy_year, 1),
        'amount', v_validated_amount,
        'total_paid', v_new_total_paid,
        'is_matured', v_reached_maturity,
        'remaining_installments', GREATEST(0, v_total_installments - v_installment_number),
        'commissions_generated', v_comm_entries_count
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4B. `reverse_payment_admin(p_payment_id, p_reason)`
--     Transactional, atomic, idempotent Admin-only payment reversal.
--     Prevents duplicate reversal & protects allocated/paid commission rows.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reverse_payment_admin(
    p_payment_id UUID,
    p_reason TEXT DEFAULT 'Administrative Reversal'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_caller_email TEXT;
    v_clean_reason TEXT := BTRIM(COALESCE(p_reason, ''));
    v_payment_policy_id UUID;
    v_payment RECORD;
    v_policy RECORD;
    v_is_rd BOOLEAN := FALSE;
    v_max_completed_inst INT := 0;
    v_locked_comm_count INT := 0;
    v_deleted_comm_count INT := 0;
    v_new_paid_count INT := 0;
    v_new_total_paid NUMERIC(14,2) := 0;
    v_total_installments INT := 1;
    v_new_policy_status public.policy_status_enum;
    v_recalibrated_due TIMESTAMP WITH TIME ZONE;
    v_pay_ist_date DATE;
    v_pay_month INT;
    v_pay_year INT;
    v_pay_fy INT;
    v_mfa_period_locked BOOLEAN := FALSE;
    v_cmd_fy_locked BOOLEAN := FALSE;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF v_caller IS NULL THEN
            RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
        END IF;

        IF public.is_impersonating() THEN
            RAISE EXCEPTION 'READ-ONLY: Payment reversal is blocked during View-As-Agent impersonation'
                USING ERRCODE = '42501';
        END IF;

        IF NOT (COALESCE(public.is_admin(), FALSE) OR COALESCE(public.is_super_admin(), FALSE)) THEN
            RAISE EXCEPTION 'Unauthorized: only active administrators can reverse payments'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF p_payment_id IS NULL THEN
        RAISE EXCEPTION 'Payment ID is required' USING ERRCODE = '22000';
    END IF;

    IF LENGTH(v_clean_reason) < 3 THEN
        RAISE EXCEPTION 'A valid reversal reason (at least 3 characters) is required' USING ERRCODE = '22000';
    END IF;

    -- Resolve parent policy ID first so all financial RPCs share one canonical lock order:
    -- `policies` -> `payments` -> `commission_ledger` (prevents deadlocks under concurrency).
    SELECT policy_id INTO v_payment_policy_id FROM public.payments WHERE id = p_payment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment record not found: %', p_payment_id USING ERRCODE = 'P0002';
    END IF;

    -- 1. Lock parent policy first
    SELECT * INTO v_policy FROM public.policies WHERE id = v_payment_policy_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated policy not found for payment reversal.' USING ERRCODE = 'P0002';
    END IF;

    -- 2. Lock target payment
    SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment record not found: %', p_payment_id USING ERRCODE = 'P0002';
    END IF;

    IF LOWER(COALESCE(v_payment.status::TEXT, '')) = 'reversed' THEN
        RAISE EXCEPTION 'This payment has already been reversed.' USING ERRCODE = '22000';
    END IF;

    IF LOWER(COALESCE(v_payment.status::TEXT, '')) <> 'completed' THEN
        RAISE EXCEPTION 'Only completed payments can be reversed (current status: %).', v_payment.status
            USING ERRCODE = '22000';
    END IF;

    -- Enforce LIFO reversal for multi-installment policies so reversing an older
    -- installment cannot wedge subsequent installment numbering with 23505 collisions.
    SELECT COALESCE(MAX(installment_number), 0)::INT
    INTO v_max_completed_inst
    FROM public.payments
    WHERE policy_id = v_policy.id
      AND LOWER(COALESCE(status::TEXT, '')) = 'completed';

    IF COALESCE(v_payment.installment_number, 1) < v_max_completed_inst THEN
        RAISE EXCEPTION 'Cannot reverse installment #% on policy % while later installment #% is still completed. Reverse the latest completed installment first.',
            v_payment.installment_number, v_policy.policy_number, v_max_completed_inst
            USING ERRCODE = '22000';
    END IF;

    -- 3. Lock linked commission ledger entries & block reversal if any entry is allocated or paid
    PERFORM 1
    FROM public.commission_ledger cl
    WHERE cl.payment_id = p_payment_id
    FOR UPDATE;

    SELECT COUNT(*)::INT INTO v_locked_comm_count
    FROM public.commission_ledger cl
    WHERE cl.payment_id = p_payment_id
      AND (cl.payout_id IS NOT NULL OR LOWER(COALESCE(cl.status, '')) IN ('allocated', 'paid'));

    IF v_locked_comm_count > 0 THEN
        RAISE EXCEPTION 'Cannot reverse payment %: % linked commission entry(ies) are already allocated or paid in a payout cycle.',
            p_payment_id, v_locked_comm_count
            USING ERRCODE = '22000';
    END IF;

    -- Evaluate whether the reversed payment fell inside a closed/locked MFA month or CMD FY
    v_pay_ist_date := (COALESCE(v_payment.paid_date, v_payment.created_at, NOW()) AT TIME ZONE 'Asia/Kolkata')::DATE;
    v_pay_month := EXTRACT(MONTH FROM v_pay_ist_date)::INT;
    v_pay_year := EXTRACT(YEAR FROM v_pay_ist_date)::INT;
    v_pay_fy := public.get_date_fy_start_year(v_pay_ist_date);
    v_mfa_period_locked := COALESCE(public.is_mfa_period_closed_or_locked(v_pay_month, v_pay_year), FALSE);
    v_cmd_fy_locked := COALESCE(public.is_cmd_fy_closed_or_locked(v_pay_fy, v_payment.agent_id), FALSE);

    -- 4. Mark payment as reversed (preserves history; MFA/CMD triggers run automatically on open periods)
    UPDATE public.payments
    SET status = 'reversed'::public.payment_status_enum,
        transaction_ref = LEFT(
            CASE
                WHEN NULLIF(BTRIM(COALESCE(v_payment.transaction_ref, '')), '') IS NOT NULL
                    THEN v_payment.transaction_ref || ' [REVERSED: ' || v_clean_reason || ']'
                ELSE '[REVERSED: ' || v_clean_reason || ']'
            END,
            255
        )
    WHERE id = p_payment_id;

    -- 5. Recompute policy totals deterministically from remaining completed payments
    SELECT COUNT(*)::INT, ROUND(COALESCE(SUM(amount), 0)::NUMERIC, 2)
    INTO v_new_paid_count, v_new_total_paid
    FROM public.payments
    WHERE policy_id = v_policy.id
      AND LOWER(COALESCE(status::TEXT, '')) = 'completed';

    v_is_rd := (UPPER(COALESCE(v_policy.plan_type::TEXT, '')) = 'RD')
               OR (UPPER(COALESCE(v_policy.plan_code, '')) LIKE 'RD%');
    v_total_installments := GREATEST(COALESCE(v_policy.total_installments, 1), 1);
    v_new_policy_status := CASE
        WHEN v_new_paid_count >= v_total_installments THEN 'matured'::public.policy_status_enum
        ELSE 'active'::public.policy_status_enum
    END;

    IF v_is_rd AND v_new_policy_status <> 'matured'::public.policy_status_enum THEN
        v_recalibrated_due := COALESCE(v_policy.start_date::TIMESTAMP WITH TIME ZONE, NOW())
            + (v_new_paid_count * INTERVAL '1 month');
    ELSIF v_new_policy_status = 'matured'::public.policy_status_enum THEN
        v_recalibrated_due := v_policy.maturity_date;
    ELSE
        -- Single-deposit FD / Pension policy back to unpaid active state
        v_recalibrated_due := COALESCE(v_policy.start_date::TIMESTAMP WITH TIME ZONE, v_policy.maturity_date);
    END IF;

    UPDATE public.policies
    SET paid_installments = v_new_paid_count,
        total_paid = v_new_total_paid,
        next_due_date = v_recalibrated_due,
        status = v_new_policy_status,
        updated_at = TIMEZONE('utc', NOW())
    WHERE id = v_policy.id;

    -- 6. Remove unpaid/unallocated commission rows linked strictly to this reversed payment
    DELETE FROM public.commission_ledger
    WHERE payment_id = p_payment_id
      AND LOWER(COALESCE(status, '')) = 'unpaid'
      AND payout_id IS NULL;
    GET DIAGNOSTICS v_deleted_comm_count = ROW_COUNT;

    -- 7. Write authoritative audit trail
    SELECT email INTO v_caller_email FROM public.profiles WHERE id = v_caller;
    PERFORM set_config('apex.in_trusted_rpc', '1', true);
    INSERT INTO public.audit_logs (
        type, action, performed_by, performed_by_email, target_uid,
        old_values, new_values, reason, success
    ) VALUES (
        'PAYMENT_REVERSED',
        'REVERSE_PAYMENT',
        v_caller,
        v_caller_email,
        v_payment.agent_id,
        JSONB_BUILD_OBJECT(
            'payment_id', v_payment.id,
            'policy_id', v_policy.id,
            'policy_number', v_policy.policy_number,
            'amount', v_payment.amount,
            'installment_number', v_payment.installment_number,
            'status', v_payment.status
        ),
        JSONB_BUILD_OBJECT(
            'status', 'reversed',
            'policy_paid_installments', v_new_paid_count,
            'policy_total_paid', v_new_total_paid,
            'deleted_unpaid_commissions', v_deleted_comm_count,
            'mfa_period_locked', v_mfa_period_locked,
            'cmd_fy_locked', v_cmd_fy_locked
        ),
        v_clean_reason,
        TRUE
    );
    PERFORM set_config('apex.in_trusted_rpc', '0', true);

    RETURN JSONB_BUILD_OBJECT(
        'success', TRUE,
        'reversed_payment_id', p_payment_id,
        'policy_id', v_policy.id,
        'paid_installments', v_new_paid_count,
        'total_paid', v_new_total_paid,
        'deleted_commissions', v_deleted_comm_count,
        'mfa_period_locked', v_mfa_period_locked,
        'cmd_fy_locked', v_cmd_fy_locked
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4C. `update_payout_status_admin(p_payout_id, p_next_status, p_notes)`
--     Transactional, atomic, idempotent Admin-only payout transition RPC.
--     Validates state machine (`generated` -> `approved` -> `paid`), ₹100 min
--     net payable invariant, paid-payout immutability, and updates linked
--     `commission_ledger` entries to `paid` when payout is marked paid.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_payout_status_admin(
    p_payout_id UUID,
    p_next_status TEXT,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    c_min_payout CONSTANT NUMERIC(12,2) := 100.00;
    v_caller UUID := auth.uid();
    v_caller_email TEXT;
    v_next TEXT := LOWER(BTRIM(COALESCE(p_next_status, '')));
    v_payout RECORD;
    v_updated RECORD;
    v_paid_ledger_count INT := 0;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF v_caller IS NULL THEN
            RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
        END IF;

        IF public.is_impersonating() THEN
            RAISE EXCEPTION 'READ-ONLY: Payout state updates are strictly disabled in View As Agent mode.'
                USING ERRCODE = '42501';
        END IF;

        IF NOT (COALESCE(public.is_admin(), FALSE) OR COALESCE(public.is_super_admin(), FALSE)) THEN
            RAISE EXCEPTION 'Unauthorized: only active administrators can approve or pay payouts'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF p_payout_id IS NULL THEN
        RAISE EXCEPTION 'Payout ID is required' USING ERRCODE = '22000';
    END IF;

    IF v_next NOT IN ('approved', 'paid') THEN
        RAISE EXCEPTION 'Invalid target payout status: %. Allowed transitions are approved or paid.', p_next_status
            USING ERRCODE = '22000';
    END IF;

    -- Lock payout row
    SELECT * INTO v_payout FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payout record not found: %', p_payout_id USING ERRCODE = 'P0002';
    END IF;

    -- Immutability check (matches trg_payouts_paid_immutability)
    IF LOWER(COALESCE(v_payout.status::TEXT, '')) = 'paid' THEN
        RAISE EXCEPTION 'IMMUTABLE: Paid payouts cannot be modified.' USING ERRCODE = '22000';
    END IF;

    -- Enforce ₹100 minimum payout invariant
    IF COALESCE(v_payout.net_amount, 0) < c_min_payout THEN
        RAISE EXCEPTION 'Payout net amount (%) is below the ₹100.00 minimum payable threshold.', v_payout.net_amount
            USING ERRCODE = '22000';
    END IF;

    -- Idempotent no-op if already in target non-paid state (`approved` -> `approved`)
    IF LOWER(COALESCE(v_payout.status::TEXT, '')) = v_next THEN
        RETURN JSONB_BUILD_OBJECT(
            'success', TRUE,
            'idempotent', TRUE,
            'payout', TO_JSONB(v_payout)
        );
    END IF;

    -- Strict forward-only state machine: generated -> approved -> paid
    IF v_next = 'approved' AND LOWER(COALESCE(v_payout.status::TEXT, '')) <> 'generated' THEN
        RAISE EXCEPTION 'Invalid payout transition from % to approved.', v_payout.status
            USING ERRCODE = '22000';
    END IF;

    IF v_next = 'paid' AND LOWER(COALESCE(v_payout.status::TEXT, '')) <> 'approved' THEN
        RAISE EXCEPTION 'Payout must be approved before marking as paid (current status: %).', v_payout.status
            USING ERRCODE = '22000';
    END IF;

    IF v_next = 'approved' THEN
        UPDATE public.payouts
        SET status = 'approved'::public.payout_status_enum,
            approved_date = TIMEZONE('utc', NOW()),
            approved_by = v_caller
        WHERE id = v_payout.id
        RETURNING * INTO v_updated;
    ELSE
        -- Transition `approved` -> `paid` atomically with linked commission_ledger rows
        UPDATE public.payouts
        SET status = 'paid'::public.payout_status_enum,
            paid_date = TIMEZONE('utc', NOW())
        WHERE id = v_payout.id
        RETURNING * INTO v_updated;

        UPDATE public.commission_ledger
        SET status = 'paid'
        WHERE payout_id = v_payout.id
          AND LOWER(COALESCE(status, '')) = 'allocated';
        GET DIAGNOSTICS v_paid_ledger_count = ROW_COUNT;
    END IF;

    SELECT email INTO v_caller_email FROM public.profiles WHERE id = v_caller;
    PERFORM set_config('apex.in_trusted_rpc', '1', true);
    INSERT INTO public.audit_logs (
        type, action, performed_by, performed_by_email, target_uid,
        old_values, new_values, reason, success
    ) VALUES (
        'PAYOUT_STATUS_UPDATED',
        'UPDATE_PAYOUT_STATUS',
        v_caller,
        v_caller_email,
        v_payout.agent_id,
        JSONB_BUILD_OBJECT('payout_id', v_payout.id, 'status', v_payout.status),
        JSONB_BUILD_OBJECT(
            'payout_id', v_payout.id,
            'status', v_next,
            'net_amount', v_payout.net_amount,
            'paid_ledger_rows', v_paid_ledger_count
        ),
        NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
        TRUE
    );
    PERFORM set_config('apex.in_trusted_rpc', '0', true);

    RETURN JSONB_BUILD_OBJECT(
        'success', TRUE,
        'idempotent', FALSE,
        'paid_ledger_rows', v_paid_ledger_count,
        'payout', TO_JSONB(v_updated)
    );
END;
$$;

-- ============================================================================
-- SECTION 5: LEAST-PRIVILEGE RLS POLICIES (PRESERVING LEGITIMATE EXISTING ONES)
-- ============================================================================

-- 5A. Financial Tables — SELECT-ONLY RLS (Zero direct client write policies!)
ALTER TABLE public.commission_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "comm_ledger_select_policy" ON public.commission_ledger;
CREATE POLICY "comm_ledger_select_policy" ON public.commission_ledger
FOR SELECT TO authenticated
USING (
    public.is_admin()
    OR public.is_super_admin()
    OR agent_id = auth.uid()
);

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payments_select_policy" ON public.payments;
CREATE POLICY "payments_select_policy" ON public.payments
FOR SELECT TO authenticated
USING (
    public.is_admin()
    OR public.is_super_admin()
    OR agent_id = auth.uid()
    OR public.is_in_my_downline(agent_id)
);

ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payouts_select_policy" ON public.payouts;
CREATE POLICY "payouts_select_policy" ON public.payouts
FOR SELECT TO authenticated
USING (
    public.is_admin()
    OR public.is_super_admin()
    OR agent_id = auth.uid()
);

ALTER TABLE public.receipts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "receipts_select_policy" ON public.receipts;
CREATE POLICY "receipts_select_policy" ON public.receipts
FOR SELECT TO authenticated
USING (
    public.is_admin()
    OR public.is_super_admin()
    OR generated_by = auth.uid()
    OR payment_id IN (
        SELECT pay.id
        FROM public.payments pay
        WHERE pay.agent_id = auth.uid()
           OR public.is_in_my_downline(pay.agent_id)
    )
    OR customer_id IN (
        SELECT c.id
        FROM public.customers c
        WHERE c.enrolled_by = auth.uid()
    )
);

-- 5B. Profiles — Preserve "Users can view own profile", add Admin SELECT & guarded UPDATE
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can view all profiles" ON public.profiles;
CREATE POLICY "Admins can view all profiles" ON public.profiles
FOR SELECT TO authenticated
USING (
    public.is_admin() OR public.is_super_admin()
);

DROP POLICY IF EXISTS "Users can update own non-privileged profile" ON public.profiles;
CREATE POLICY "Users can update own non-privileged profile" ON public.profiles
FOR UPDATE TO authenticated
USING (
    id = auth.uid()
    AND public.is_active_user()
    AND NOT public.is_impersonating()
)
WITH CHECK (
    id = auth.uid()
    AND public.is_active_user()
    AND NOT public.is_impersonating()
);

DROP POLICY IF EXISTS "Admins can update profiles" ON public.profiles;
CREATE POLICY "Admins can update profiles" ON public.profiles
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

-- 5C. Customers — Preserve existing SELECT & INSERT, add active scoped UPDATE
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Agents and admins can update enrolled customers" ON public.customers;
CREATE POLICY "Agents and admins can update enrolled customers" ON public.customers
FOR UPDATE TO authenticated
USING (
    public.is_active_user()
    AND (enrolled_by = auth.uid() OR public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    public.is_active_user()
    AND (enrolled_by = auth.uid() OR public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

-- 5D. Policies — Preserve existing SELECT & INSERT, add active Admin UPDATE
ALTER TABLE public.policies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can update policies" ON public.policies;
CREATE POLICY "Admins can update policies" ON public.policies
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

-- 5E. Master Data & Configuration Tables (`plans_master`, `commission_master`, `branches`, `system_summaries`, `counters`)
--     Replace leaky `public` `USING (true)` policies with active-authenticated reads and INSERT/UPDATE-only Admin writes (NO DELETE!).
ALTER TABLE public.commission_master ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read commission_master" ON public.commission_master;
DROP POLICY IF EXISTS "Allow admin manage commission_master" ON public.commission_master;
DROP POLICY IF EXISTS "commission_master_auth_select" ON public.commission_master;
DROP POLICY IF EXISTS "commission_master_admin_write" ON public.commission_master;
DROP POLICY IF EXISTS "commission_master_admin_insert" ON public.commission_master;
DROP POLICY IF EXISTS "commission_master_admin_update" ON public.commission_master;

CREATE POLICY "commission_master_auth_select" ON public.commission_master
FOR SELECT TO authenticated
USING (public.is_active_user());

CREATE POLICY "commission_master_admin_insert" ON public.commission_master
FOR INSERT TO authenticated
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

CREATE POLICY "commission_master_admin_update" ON public.commission_master
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

ALTER TABLE public.plans_master ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read plans_master" ON public.plans_master;
DROP POLICY IF EXISTS "Allow admin manage plans_master" ON public.plans_master;
DROP POLICY IF EXISTS "plans_master_auth_select" ON public.plans_master;
DROP POLICY IF EXISTS "plans_master_admin_write" ON public.plans_master;
DROP POLICY IF EXISTS "plans_master_admin_insert" ON public.plans_master;
DROP POLICY IF EXISTS "plans_master_admin_update" ON public.plans_master;

CREATE POLICY "plans_master_auth_select" ON public.plans_master
FOR SELECT TO authenticated
USING (public.is_active_user());

CREATE POLICY "plans_master_admin_insert" ON public.plans_master
FOR INSERT TO authenticated
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

CREATE POLICY "plans_master_admin_update" ON public.plans_master
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

ALTER TABLE public.counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read counters" ON public.counters;
DROP POLICY IF EXISTS "Allow admin manage counters" ON public.counters;
DROP POLICY IF EXISTS "counters_admin_select" ON public.counters;

CREATE POLICY "counters_admin_select" ON public.counters
FOR SELECT TO authenticated
USING (public.is_admin() OR public.is_super_admin());

ALTER TABLE public.branches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "branches_auth_select" ON public.branches;
DROP POLICY IF EXISTS "branches_admin_write" ON public.branches;
DROP POLICY IF EXISTS "branches_admin_insert" ON public.branches;
DROP POLICY IF EXISTS "branches_admin_update" ON public.branches;

CREATE POLICY "branches_auth_select" ON public.branches
FOR SELECT TO authenticated
USING (public.is_active_user());

CREATE POLICY "branches_admin_insert" ON public.branches
FOR INSERT TO authenticated
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

CREATE POLICY "branches_admin_update" ON public.branches
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

ALTER TABLE public.system_summaries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "system_summaries_auth_select" ON public.system_summaries;
DROP POLICY IF EXISTS "system_summaries_admin_write" ON public.system_summaries;
DROP POLICY IF EXISTS "system_summaries_admin_insert" ON public.system_summaries;
DROP POLICY IF EXISTS "system_summaries_admin_update" ON public.system_summaries;

CREATE POLICY "system_summaries_auth_select" ON public.system_summaries
FOR SELECT TO authenticated
USING (public.is_active_user());

CREATE POLICY "system_summaries_admin_insert" ON public.system_summaries
FOR INSERT TO authenticated
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

CREATE POLICY "system_summaries_admin_update" ON public.system_summaries
FOR UPDATE TO authenticated
USING (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
)
WITH CHECK (
    (public.is_admin() OR public.is_super_admin())
    AND NOT public.is_impersonating()
);

-- 5F. Audit Logs — Active Admin SELECT, append-only active authenticated INSERT
--     (BEFORE INSERT trigger `trg_audit_logs_actor_guard` stamps `performed_by := auth.uid()`
--      and `performed_by_email` before this WITH CHECK runs, preventing actor/email spoofing.)
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "audit_logs_admin_select" ON public.audit_logs;
DROP POLICY IF EXISTS "audit_logs_auth_insert" ON public.audit_logs;

CREATE POLICY "audit_logs_admin_select" ON public.audit_logs
FOR SELECT TO authenticated
USING (public.is_admin() OR public.is_super_admin());

CREATE POLICY "audit_logs_auth_insert" ON public.audit_logs
FOR INSERT TO authenticated
WITH CHECK (
    public.is_active_user()
    AND performed_by = auth.uid()
);

-- ============================================================================
-- SECTION 6: STRICT LEAST-PRIVILEGE TABLE & RPC GRANTS (ZERO ANON EXPOSURE)
-- ============================================================================

-- 6A. Table privileges: revoke ALL from PUBLIC & anon on every application table,
--     and strip TRUNCATE/TRIGGER/REFERENCES & direct financial writes from authenticated.
REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON TABLE public.profiles TO authenticated;

REVOKE ALL ON TABLE public.customers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.customers TO authenticated;

REVOKE ALL ON TABLE public.policies FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.policies TO authenticated;

-- Financial & ledger tables: SELECT-ONLY for authenticated (mutations strictly via SECURITY DEFINER RPCs)
REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;

REVOKE ALL ON TABLE public.receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.receipts TO authenticated;

REVOKE ALL ON TABLE public.commission_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.commission_ledger TO authenticated;

REVOKE ALL ON TABLE public.payouts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payouts TO authenticated;

REVOKE ALL ON TABLE public.agent_cmd_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_cmd_records TO authenticated;

REVOKE ALL ON TABLE public.agent_cmd_contributions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_cmd_contributions TO authenticated;

-- Reaffirm SELECT-only least-privilege grants across all 4 MFA tables (full 22-table coverage)
REVOKE ALL ON TABLE public.agent_mfa_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_mfa_records TO authenticated;

REVOKE ALL ON TABLE public.agent_mfa_contributions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_mfa_contributions TO authenticated;

REVOKE ALL ON TABLE public.agent_mfa_cascading_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_mfa_cascading_allocations TO authenticated;

REVOKE ALL ON TABLE public.mfa_hierarchy_issues FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.mfa_hierarchy_issues TO authenticated;

REVOKE ALL ON TABLE public.counters FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.counters TO authenticated;

-- Master data & operational tables (NO client DELETE on protected master/config tables!)
REVOKE ALL ON TABLE public.branches FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.branches TO authenticated;

REVOKE ALL ON TABLE public.plans_master FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.plans_master TO authenticated;

REVOKE ALL ON TABLE public.commission_master FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.commission_master TO authenticated;

REVOKE ALL ON TABLE public.system_summaries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.system_summaries TO authenticated;

REVOKE ALL ON TABLE public.admin_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.admin_sessions TO authenticated;

REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO authenticated;

REVOKE ALL ON TABLE public.notifications FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.notifications TO authenticated;

REVOKE ALL ON TABLE public.promotions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.promotions TO authenticated;

-- 6B. Internal & Legacy RPCs: revoke from PUBLIC, anon, AND authenticated
REVOKE ALL ON FUNCTION public.ensure_agent_mfa_record(UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recalculate_agent_mfa_month(UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recalculate_cascading_mfa_month(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_policy_mfa_contribution(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_policy_mfa_contribution_ex(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_next_sm_agent_code() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_next_kb_agent_code() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_contrib_after_delete() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_enforce_paid_payout_immutability() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_payments_sync_mfa() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_policies_sync_mfa() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_profiles_cascade_mfa_sync() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_protect_locked_agent_mfa_record() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_protect_locked_mfa_child_rows() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_profiles_protect_privileged_fields() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_audit_logs_enforce_actor() FROM PUBLIC, anon, authenticated;

-- 6C. Authenticated-only public RPCs: revoke PUBLIC & anon, grant ONLY authenticated
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

REVOKE ALL ON FUNCTION public.is_super_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated;

REVOKE ALL ON FUNCTION public.is_impersonating() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_impersonating() TO authenticated;

REVOKE ALL ON FUNCTION public.is_active_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

REVOKE ALL ON FUNCTION public.is_in_my_downline(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_in_my_downline(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.get_downline(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_downline(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.record_payment_and_commission(UUID, NUMERIC, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, TEXT, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_and_commission(UUID, NUMERIC, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, TEXT, TIMESTAMP WITH TIME ZONE) TO authenticated;

REVOKE ALL ON FUNCTION public.reverse_payment_admin(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverse_payment_admin(UUID, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.update_payout_status_admin(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_payout_status_admin(UUID, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_agent_business_breakdown(UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_agent_business_breakdown(UUID, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_team_business_breakdown(UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_team_business_breakdown(UUID, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.is_mfa_period_closed_or_locked(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_mfa_period_closed_or_locked(INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_mfa_slab_for_rank(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_mfa_slab_for_rank(INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_mfa_credit_percentage(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_mfa_credit_percentage(INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_policy_duration_years(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_policy_duration_years(TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.get_ist_ym() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ist_ym() TO authenticated;

REVOKE ALL ON FUNCTION public.resolve_plan_category(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_plan_category(TEXT, TEXT) TO authenticated;

-- Keep Agent ID login resolution RPC accessible to anon & authenticated
REVOKE ALL ON FUNCTION public.resolve_agent_login_email(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_agent_login_email(TEXT) TO anon, authenticated;

COMMIT;
