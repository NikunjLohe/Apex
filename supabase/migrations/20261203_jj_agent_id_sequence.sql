-- ============================================================================
-- APEX PERFORMANCE PORTAL — CENTRALIZED JJ AGENT ID SEQUENCE (JJ00001+)
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-01 (IST)
-- Purpose:
--   - Introduces a concurrency-safe PostgreSQL sequence (`agent_jj_code_seq`)
--     and centralized allocator RPC (`get_next_jj_agent_code`) issuing
--     5-digit zero-padded IDs: JJ00001, JJ00002, JJ00003, ...
--   - Enforces database-level case-insensitive uniqueness on `profiles.sponsor_code`.
--   - Adds a BEFORE INSERT safety trigger so ANY agent creation path that omits
--     `sponsor_code` atomically receives the next sequential JJ ID at the DB layer.
--   - Preserves all existing SM* (Swami 1-6: SM00001-SM00006), KB*, PD*, and
--     APEX001 IDs completely unchanged; explicit SM/KB inserts never consume JJ IDs.
--   - Strictly additive: does not modify MFA, CMD, commissions, payouts, or
--     promotion/rank logic.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Concurrency-Safe PostgreSQL Sequence (Monotonic, Atomic, Zero Race)
-- ----------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.agent_jj_code_seq
    AS BIGINT
    INCREMENT BY 1
    MINVALUE 1
    START WITH 1
    CACHE 1;

-- Synchronize sequence cleanly without ever moving backward or reusing an existing JJ ID.
-- If zero JJ* profiles exist, positions sequence so the very first nextval() returns 1 (JJ00001).
DO $$
DECLARE
    v_max_jj BIGINT;
    v_seq_last BIGINT;
    v_seq_called BOOLEAN;
BEGIN
    SELECT MAX(substring(UPPER(BTRIM(sponsor_code)) FROM '^JJ([0-9]+)$')::BIGINT)
    INTO v_max_jj
    FROM public.profiles
    WHERE UPPER(BTRIM(COALESCE(sponsor_code, ''))) ~ '^JJ[0-9]+$';

    SELECT last_value, is_called
    INTO v_seq_last, v_seq_called
    FROM public.agent_jj_code_seq;

    IF COALESCE(v_max_jj, 0) > 0 THEN
        IF NOT v_seq_called OR v_max_jj > v_seq_last THEN
            PERFORM setval('public.agent_jj_code_seq', v_max_jj, true);
        END IF;
    ELSIF NOT v_seq_called THEN
        PERFORM setval('public.agent_jj_code_seq', 1, false);
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Database-Level Case-Insensitive Uniqueness on Agent IDs (`sponsor_code`)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_dup_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_dup_count
    FROM (
        SELECT UPPER(BTRIM(sponsor_code)) AS norm_code
        FROM public.profiles
        WHERE sponsor_code IS NOT NULL AND BTRIM(sponsor_code) <> ''
        GROUP BY UPPER(BTRIM(sponsor_code))
        HAVING COUNT(*) > 1
    ) d;

    IF v_dup_count > 0 THEN
        RAISE EXCEPTION 'ABORT: Found % duplicate case-insensitive sponsor_code value(s) in public.profiles', v_dup_count;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_profiles_sponsor_code_ci
    ON public.profiles (UPPER(BTRIM(sponsor_code)))
    WHERE sponsor_code IS NOT NULL AND BTRIM(sponsor_code) <> '';

-- ----------------------------------------------------------------------------
-- 3. Internal Monotonic JJ Allocator (Strictly Internal, Revoked From Clients)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.allocate_jj_agent_code_internal()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_num BIGINT;
    v_code TEXT;
    v_attempts INTEGER := 0;
BEGIN
    LOOP
        v_attempts := v_attempts + 1;
        IF v_attempts > 1000 THEN
            RAISE EXCEPTION 'Unable to allocate a unique JJ agent ID after 1000 attempts';
        END IF;

        v_num := nextval('public.agent_jj_code_seq');
        v_code := 'JJ' || LPAD(v_num::TEXT, 5, '0');

        IF NOT EXISTS (
            SELECT 1
            FROM public.profiles
            WHERE UPPER(BTRIM(COALESCE(sponsor_code, ''))) = v_code
        ) THEN
            RETURN v_code;
        END IF;
    END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Authorized Public RPCs (`get_next_jj_agent_code` & `get_next_agent_code`)
--    - Requires authenticated Admin/Super Admin OR active Agent with Rank >= 2
--      (Rank 1 AO cannot recruit), or service_role.
--    - Strictly denies anonymous (`anon`) and Rank 1 callers.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_next_jj_agent_code()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_role TEXT := COALESCE(auth.role(), '');
    v_can_recruit BOOLEAN := false;
BEGIN
    IF v_role = 'service_role' THEN
        v_can_recruit := true;
    ELSE
        IF v_caller IS NULL THEN
            RAISE EXCEPTION 'Authentication required to allocate a new JJ Agent ID';
        END IF;

        IF COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false) THEN
            v_can_recruit := true;
        ELSE
            SELECT EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.id = v_caller
                  AND LOWER(COALESCE(p.status::TEXT, 'active')) = 'active'
                  AND COALESCE(p.rank, 1) >= 2
            )
            INTO v_can_recruit;
        END IF;
    END IF;

    IF NOT v_can_recruit THEN
        RAISE EXCEPTION 'Unauthorized: only administrators or active Rank 2+ sponsors can allocate new Agent IDs';
    END IF;

    RETURN public.allocate_jj_agent_code_internal();
END;
$$;

-- Keep generic `get_next_agent_code()` unified on the exact same JJ sequence
CREATE OR REPLACE FUNCTION public.get_next_agent_code()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN public.get_next_jj_agent_code();
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. BEFORE INSERT Safety Trigger on `public.profiles`
--    - Any non-admin insert omitting `sponsor_code` atomically receives the
--      next JJ00001+ ID from `agent_jj_code_seq`.
--    - Normalizes explicit codes to UPPER(BTRIM(...)).
--    - If an explicit JJ code is inserted manually, advances `agent_jj_code_seq`
--      forward (never backward) so it can never be reissued.
--    - Explicit SM*/KB*/APEX* codes NEVER consume or advance `agent_jj_code_seq`.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_profiles_auto_jj_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_clean TEXT;
    v_manual_num BIGINT;
    v_seq_last BIGINT;
    v_seq_called BOOLEAN;
BEGIN
    v_clean := UPPER(BTRIM(COALESCE(NEW.sponsor_code, '')));

    IF v_clean = '' THEN
        IF NOT COALESCE(NEW.is_super_admin, false) AND NOT COALESCE(NEW.is_admin, false) THEN
            NEW.sponsor_code := public.allocate_jj_agent_code_internal();
        END IF;
        RETURN NEW;
    END IF;

    NEW.sponsor_code := v_clean;

    IF v_clean ~ '^JJ[0-9]+$' THEN
        v_manual_num := substring(v_clean FROM '^JJ([0-9]+)$')::BIGINT;
        SELECT last_value, is_called
        INTO v_seq_last, v_seq_called
        FROM public.agent_jj_code_seq;

        IF (NOT v_seq_called AND v_manual_num >= 1) OR (v_seq_called AND v_manual_num > v_seq_last) THEN
            PERFORM setval('public.agent_jj_code_seq', v_manual_num, true);
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_assign_jj_code ON public.profiles;
CREATE TRIGGER trg_profiles_assign_jj_code
BEFORE INSERT ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.trg_profiles_auto_jj_code();

-- ----------------------------------------------------------------------------
-- 6. Strict Least-Privilege Grants (Supabase-Safe Explicit Revokes)
-- ----------------------------------------------------------------------------
REVOKE ALL ON SEQUENCE public.agent_jj_code_seq FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.allocate_jj_agent_code_internal() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_profiles_auto_jj_code() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_next_jj_agent_code() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_next_agent_code() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_next_jj_agent_code() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_next_agent_code() TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Built-In Atomic Self-Test (Verifies JJ00001 -> JJ00002 -> JJ00003 Format
--    Without Consuming Numbers When Zero JJ Profiles Exist)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_existing_jj INTEGER;
    v_c1 TEXT;
    v_c2 TEXT;
    v_c3 TEXT;
BEGIN
    SELECT COUNT(*) INTO v_existing_jj
    FROM public.profiles
    WHERE UPPER(BTRIM(COALESCE(sponsor_code, ''))) ~ '^JJ[0-9]+$';

    IF v_existing_jj = 0 THEN
        v_c1 := public.allocate_jj_agent_code_internal();
        v_c2 := public.allocate_jj_agent_code_internal();
        v_c3 := public.allocate_jj_agent_code_internal();

        IF v_c1 <> 'JJ00001' OR v_c2 <> 'JJ00002' OR v_c3 <> 'JJ00003' THEN
            RAISE EXCEPTION 'JJ sequence self-test failed: got %, %, %', v_c1, v_c2, v_c3;
        END IF;

        -- Restore clean starting point (1, false) because zero JJ profiles exist yet
        PERFORM setval('public.agent_jj_code_seq', 1, false);
    END IF;
END $$;

COMMIT;
