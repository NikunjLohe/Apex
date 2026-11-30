-- ============================================================================
-- APEX PERFORMANCE PORTAL
-- Migration: Canonical RD/FD/Pension Business Attribution, Hierarchy-Scoped
--            Agent/Team Business RPCs & Minimum Payout Threshold (₹100)
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Plan Category Normalization Helper ('RD' | 'FD' | 'PENS')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_plan_category(
    p_plan_type TEXT,
    p_plan_code TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_type TEXT := UPPER(COALESCE(BTRIM(p_plan_type), ''));
    v_code TEXT := UPPER(COALESCE(BTRIM(p_plan_code), ''));
BEGIN
    IF v_type LIKE 'PENS%' OR v_code LIKE 'PENS%' THEN
        RETURN 'PENS';
    END IF;
    IF v_type LIKE 'FD%' OR v_code LIKE 'FD%' THEN
        RETURN 'FD';
    END IF;
    RETURN 'RD';
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Agent Business Breakdown RPC (Strict Hierarchy & Period Attribution)
--    - RD: Credits ONLY qualifying installment payments attributed to their
--          actual IST payment month/year (never monthly_amount * 12, never
--          duplicated across months).
--    - FD / PENS: Credits single-deposit amount once per policy on its first
--          qualifying payment event in IST month/year (never double-counted).
--    - Period filters:
--        * p_month IS NULL AND p_year IS NULL => All-Time cumulative Total
--        * p_month IS NOT NULL AND p_year IS NOT NULL => Specific month/year
--    - Also computes `fresh_business` for the selected period (or current IST
--      month/year when All-Time is requested).
--    - Security: Caller may inspect only self, an agent within get_downline(caller),
--      or any agent when Admin / Super Admin.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_agent_business_breakdown(
    p_agent_id UUID DEFAULT NULL,
    p_month INTEGER DEFAULT NULL,
    p_year INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_target_id UUID;
    v_is_admin BOOLEAN := false;
    v_in_downline BOOLEAN := false;
    v_ist_now TIMESTAMP := (NOW() AT TIME ZONE 'Asia/Kolkata');
    v_cur_month INTEGER := EXTRACT(MONTH FROM v_ist_now)::INTEGER;
    v_cur_year INTEGER := EXTRACT(YEAR FROM v_ist_now)::INTEGER;
    v_fresh_month INTEGER;
    v_fresh_year INTEGER;
    v_total_business NUMERIC(14,2) := 0;
    v_rd_business NUMERIC(14,2) := 0;
    v_fd_business NUMERIC(14,2) := 0;
    v_pension_business NUMERIC(14,2) := 0;
    v_fresh_business NUMERIC(14,2) := 0;
    v_fresh_rd NUMERIC(14,2) := 0;
    v_fresh_fd NUMERIC(14,2) := 0;
    v_fresh_pens NUMERIC(14,2) := 0;
    v_rd_policies_count INTEGER := 0;
    v_rd_installments_count INTEGER := 0;
    v_fd_policies_count INTEGER := 0;
    v_pension_policies_count INTEGER := 0;
    v_total_policies_count INTEGER := 0;
    v_items JSONB := '[]'::jsonb;
    v_fresh_items JSONB := '[]'::jsonb;
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    v_target_id := COALESCE(p_agent_id, v_caller);
    IF v_target_id IS NULL THEN
        RAISE EXCEPTION 'Agent ID is required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF NOT v_is_admin AND v_target_id <> v_caller THEN
        SELECT EXISTS (
            SELECT 1 FROM public.get_downline(v_caller) d WHERE d.id = v_target_id
        ) INTO v_in_downline;

        IF NOT v_in_downline THEN
            RAISE EXCEPTION 'Unauthorized: agent % is outside your hierarchy scope', v_target_id;
        END IF;
    END IF;

    IF p_month IS NOT NULL AND (p_month < 1 OR p_month > 12) THEN
        RAISE EXCEPTION 'Invalid month: %', p_month;
    END IF;

    v_fresh_month := COALESCE(p_month, v_cur_month);
    v_fresh_year := COALESCE(p_year, v_cur_year);

    WITH valid_payments AS (
        SELECT
            pay.id AS payment_id,
            pay.policy_id,
            pol.agent_id,
            pol.customer_id,
            COALESCE(c.name, '—') AS customer_name,
            COALESCE(c.customer_id, '—') AS customer_code,
            COALESCE(pol.policy_number, '—') AS policy_number,
            COALESCE(pol.plan_code, pol.plan_type::TEXT, 'RD') AS plan_code,
            public.resolve_plan_category(pol.plan_type::TEXT, pol.plan_code::TEXT) AS category,
            GREATEST(1, COALESCE(pay.installment_number, 1))::INTEGER AS installment_number,
            ROUND(COALESCE(NULLIF(pay.amount, 0), pol.monthly_amount, pol.fd_amount, 0)::NUMERIC, 2) AS raw_payment_amount,
            ROUND(COALESCE(pol.monthly_amount, 0)::NUMERIC, 2) AS monthly_amount,
            ROUND(COALESCE(pol.fd_amount, 0)::NUMERIC, 2) AS fd_amount,
            COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ) AS business_date,
            EXTRACT(MONTH FROM COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ))::INTEGER AS biz_month,
            EXTRACT(YEAR FROM COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ))::INTEGER AS biz_year,
            COALESCE(pay.paid_date, pay.created_at) AS credited_at,
            LOWER(COALESCE(pay.status::TEXT, 'completed')) AS payment_status
        FROM public.payments pay
        JOIN public.policies pol ON pol.id = pay.policy_id
        LEFT JOIN public.customers c ON c.id = pol.customer_id
        WHERE pol.agent_id = v_target_id
          AND LOWER(COALESCE(pol.status::TEXT, 'active')) NOT IN ('cancelled', 'rejected')
          AND LOWER(COALESCE(pay.status::TEXT, 'completed')) NOT IN ('reversed', 'cancelled', 'failed', 'pending', 'rejected')
    ),
    attributed AS (
        SELECT
            vp.*,
            CASE
                WHEN vp.category = 'RD' THEN ROUND(COALESCE(NULLIF(vp.raw_payment_amount, 0), vp.monthly_amount, 0)::NUMERIC, 2)
                ELSE ROUND(COALESCE(NULLIF(vp.fd_amount, 0), NULLIF(vp.raw_payment_amount, 0), 0)::NUMERIC, 2)
            END AS credit_amount,
            CASE
                WHEN vp.category = 'RD' THEN ROW_NUMBER() OVER (
                    PARTITION BY vp.payment_id
                    ORDER BY vp.credited_at ASC
                )
                ELSE ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id
                    ORDER BY vp.business_date ASC, vp.installment_number ASC, vp.credited_at ASC, vp.payment_id ASC
                )
            END AS attribution_rn
        FROM valid_payments vp
    ),
    canonical_events AS (
        SELECT *
        FROM attributed
        WHERE attribution_rn = 1
          AND credit_amount > 0
    ),
    selected_events AS (
        SELECT *
        FROM canonical_events ce
        WHERE (p_month IS NULL OR ce.biz_month = p_month)
          AND (p_year IS NULL OR ce.biz_year = p_year)
    ),
    fresh_events AS (
        SELECT *
        FROM canonical_events ce
        WHERE ce.biz_month = v_fresh_month
          AND ce.biz_year = v_fresh_year
    )
    SELECT
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM selected_events), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM selected_events WHERE category = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM selected_events WHERE category = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM selected_events WHERE category = 'PENS'), 0),
        COALESCE((SELECT COUNT(DISTINCT policy_id) FROM selected_events WHERE category = 'RD'), 0)::INTEGER,
        COALESCE((SELECT COUNT(*) FROM selected_events WHERE category = 'RD'), 0)::INTEGER,
        COALESCE((SELECT COUNT(DISTINCT policy_id) FROM selected_events WHERE category = 'FD'), 0)::INTEGER,
        COALESCE((SELECT COUNT(DISTINCT policy_id) FROM selected_events WHERE category = 'PENS'), 0)::INTEGER,
        COALESCE((SELECT COUNT(DISTINCT policy_id) FROM selected_events), 0)::INTEGER,
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM fresh_events), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM fresh_events WHERE category = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM fresh_events WHERE category = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM fresh_events WHERE category = 'PENS'), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', se.payment_id,
                    'payment_id', se.payment_id,
                    'policy_id', se.policy_id,
                    'agent_id', se.agent_id,
                    'policy_number', se.policy_number,
                    'customer_id', se.customer_id,
                    'customer_code', se.customer_code,
                    'customer_name', se.customer_name,
                    'plan_code', se.plan_code,
                    'category', se.category,
                    'installment_number', se.installment_number,
                    'business_date', se.business_date,
                    'month', se.biz_month,
                    'year', se.biz_year,
                    'credit_amount', se.credit_amount,
                    'status', se.payment_status
                )
                ORDER BY se.business_date DESC, se.credited_at DESC, se.installment_number DESC
            )
            FROM selected_events se
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', fe.payment_id,
                    'payment_id', fe.payment_id,
                    'policy_id', fe.policy_id,
                    'agent_id', fe.agent_id,
                    'policy_number', fe.policy_number,
                    'customer_id', fe.customer_id,
                    'customer_code', fe.customer_code,
                    'customer_name', fe.customer_name,
                    'plan_code', fe.plan_code,
                    'category', fe.category,
                    'installment_number', fe.installment_number,
                    'business_date', fe.business_date,
                    'month', fe.biz_month,
                    'year', fe.biz_year,
                    'credit_amount', fe.credit_amount,
                    'status', fe.payment_status
                )
                ORDER BY fe.business_date DESC, fe.credited_at DESC, fe.installment_number DESC
            )
            FROM fresh_events fe
        ), '[]'::jsonb)
    INTO
        v_total_business,
        v_rd_business,
        v_fd_business,
        v_pension_business,
        v_rd_policies_count,
        v_rd_installments_count,
        v_fd_policies_count,
        v_pension_policies_count,
        v_total_policies_count,
        v_fresh_business,
        v_fresh_rd,
        v_fresh_fd,
        v_fresh_pens,
        v_items,
        v_fresh_items;

    RETURN jsonb_build_object(
        'agent_id', v_target_id,
        'month', p_month,
        'year', p_year,
        'fresh_month', v_fresh_month,
        'fresh_year', v_fresh_year,
        'current_ist_month', v_cur_month,
        'current_ist_year', v_cur_year,
        'total_business', v_total_business,
        'rd_business', v_rd_business,
        'fd_business', v_fd_business,
        'pension_business', v_pension_business,
        'rd_policies_count', v_rd_policies_count,
        'rd_installments_count', v_rd_installments_count,
        'fd_policies_count', v_fd_policies_count,
        'pension_policies_count', v_pension_policies_count,
        'total_policies_count', v_total_policies_count,
        'fresh_business', v_fresh_business,
        'fresh_rd_business', v_fresh_rd,
        'fresh_fd_business', v_fresh_fd,
        'fresh_pension_business', v_fresh_pens,
        'items', v_items,
        'fresh_items', v_fresh_items
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Team Business Breakdown RPC (Self + Permitted Downline Subtree)
--    - Enforces get_downline hierarchy in SQL.
--    - Guarantees single-counted rollup (SUM(agents.total_business) = combined).
--    - Applies identical RD installment + FD/Pension business attribution rules.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_team_business_breakdown(
    p_root_agent_id UUID DEFAULT NULL,
    p_month INTEGER DEFAULT NULL,
    p_year INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_root_id UUID;
    v_is_admin BOOLEAN := false;
    v_in_downline BOOLEAN := false;
    v_ist_now TIMESTAMP := (NOW() AT TIME ZONE 'Asia/Kolkata');
    v_cur_month INTEGER := EXTRACT(MONTH FROM v_ist_now)::INTEGER;
    v_cur_year INTEGER := EXTRACT(YEAR FROM v_ist_now)::INTEGER;
    v_fresh_month INTEGER;
    v_fresh_year INTEGER;
    v_combined NUMERIC(14,2) := 0;
    v_personal NUMERIC(14,2) := 0;
    v_downline NUMERIC(14,2) := 0;
    v_direct NUMERIC(14,2) := 0;
    v_team_rd NUMERIC(14,2) := 0;
    v_team_fd NUMERIC(14,2) := 0;
    v_team_pens NUMERIC(14,2) := 0;
    v_fresh_team NUMERIC(14,2) := 0;
    v_downline_count INTEGER := 0;
    v_agents JSONB := '[]'::jsonb;
    v_items JSONB := '[]'::jsonb;
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    v_root_id := COALESCE(p_root_agent_id, v_caller);
    IF v_root_id IS NULL THEN
        RAISE EXCEPTION 'Root agent ID is required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF NOT v_is_admin AND v_root_id <> v_caller THEN
        SELECT EXISTS (
            SELECT 1 FROM public.get_downline(v_caller) d WHERE d.id = v_root_id
        ) INTO v_in_downline;

        IF NOT v_in_downline THEN
            RAISE EXCEPTION 'Unauthorized: agent % is outside your hierarchy scope', v_root_id;
        END IF;
    END IF;

    IF p_month IS NOT NULL AND (p_month < 1 OR p_month > 12) THEN
        RAISE EXCEPTION 'Invalid month: %', p_month;
    END IF;

    v_fresh_month := COALESCE(p_month, v_cur_month);
    v_fresh_year := COALESCE(p_year, v_cur_year);

    WITH raw_nodes AS (
        SELECT v_root_id AS id, 0 AS depth
        UNION ALL
        SELECT d.id, COALESCE(d.depth, 1) AS depth
        FROM public.get_downline(v_root_id) d
        WHERE d.id <> v_root_id
    ),
    team_nodes AS (
        SELECT DISTINCT ON (id) id, depth
        FROM raw_nodes
        ORDER BY id, depth ASC
    ),
    valid_payments AS (
        SELECT
            pay.id AS payment_id,
            pay.policy_id,
            pol.agent_id,
            COALESCE(ag_pr.name, '—') AS agent_name,
            COALESCE(ag_pr.sponsor_code, '—') AS agent_code,
            pol.customer_id,
            COALESCE(c.name, '—') AS customer_name,
            COALESCE(c.customer_id, '—') AS customer_code,
            COALESCE(pol.policy_number, '—') AS policy_number,
            COALESCE(pol.plan_code, pol.plan_type::TEXT, 'RD') AS plan_code,
            public.resolve_plan_category(pol.plan_type::TEXT, pol.plan_code::TEXT) AS category,
            GREATEST(1, COALESCE(pay.installment_number, 1))::INTEGER AS installment_number,
            ROUND(COALESCE(NULLIF(pay.amount, 0), pol.monthly_amount, pol.fd_amount, 0)::NUMERIC, 2) AS raw_payment_amount,
            ROUND(COALESCE(pol.monthly_amount, 0)::NUMERIC, 2) AS monthly_amount,
            ROUND(COALESCE(pol.fd_amount, 0)::NUMERIC, 2) AS fd_amount,
            COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ) AS business_date,
            EXTRACT(MONTH FROM COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ))::INTEGER AS biz_month,
            EXTRACT(YEAR FROM COALESCE(
                (pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                pol.start_date,
                (pay.created_at AT TIME ZONE 'Asia/Kolkata')::DATE
            ))::INTEGER AS biz_year,
            COALESCE(pay.paid_date, pay.created_at) AS credited_at,
            LOWER(COALESCE(pay.status::TEXT, 'completed')) AS payment_status
        FROM public.payments pay
        JOIN public.policies pol ON pol.id = pay.policy_id
        JOIN team_nodes tn ON tn.id = pol.agent_id
        LEFT JOIN public.profiles ag_pr ON ag_pr.id = pol.agent_id
        LEFT JOIN public.customers c ON c.id = pol.customer_id
        WHERE LOWER(COALESCE(pol.status::TEXT, 'active')) NOT IN ('cancelled', 'rejected')
          AND LOWER(COALESCE(pay.status::TEXT, 'completed')) NOT IN ('reversed', 'cancelled', 'failed', 'pending', 'rejected')
    ),
    attributed AS (
        SELECT
            vp.*,
            CASE
                WHEN vp.category = 'RD' THEN ROUND(COALESCE(NULLIF(vp.raw_payment_amount, 0), vp.monthly_amount, 0)::NUMERIC, 2)
                ELSE ROUND(COALESCE(NULLIF(vp.fd_amount, 0), NULLIF(vp.raw_payment_amount, 0), 0)::NUMERIC, 2)
            END AS credit_amount,
            CASE
                WHEN vp.category = 'RD' THEN ROW_NUMBER() OVER (
                    PARTITION BY vp.payment_id
                    ORDER BY vp.credited_at ASC
                )
                ELSE ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id
                    ORDER BY vp.business_date ASC, vp.installment_number ASC, vp.credited_at ASC, vp.payment_id ASC
                )
            END AS attribution_rn
        FROM valid_payments vp
    ),
    canonical_events AS (
        SELECT *
        FROM attributed
        WHERE attribution_rn = 1
          AND credit_amount > 0
    ),
    selected_events AS (
        SELECT *
        FROM canonical_events ce
        WHERE (p_month IS NULL OR ce.biz_month = p_month)
          AND (p_year IS NULL OR ce.biz_year = p_year)
    ),
    fresh_events AS (
        SELECT *
        FROM canonical_events ce
        WHERE ce.biz_month = v_fresh_month
          AND ce.biz_year = v_fresh_year
    ),
    agent_agg AS (
        SELECT
            tn.id AS agent_id,
            tn.depth,
            (tn.id = v_root_id) AS is_self,
            COALESCE(pr.name, '—') AS name,
            COALESCE(pr.sponsor_code, '—') AS sponsor_code,
            COALESCE(pr.rank, 1)::INTEGER AS rank,
            pr.sponsor_id,
            COALESCE(pr.status::TEXT, 'active') AS status,
            COALESCE(ROUND(SUM(se.credit_amount) FILTER (WHERE se.category = 'RD'), 2), 0) AS rd_business,
            COALESCE(ROUND(SUM(se.credit_amount) FILTER (WHERE se.category = 'FD'), 2), 0) AS fd_business,
            COALESCE(ROUND(SUM(se.credit_amount) FILTER (WHERE se.category = 'PENS'), 2), 0) AS pension_business,
            COALESCE(ROUND(SUM(se.credit_amount), 2), 0) AS total_business,
            COALESCE(COUNT(DISTINCT se.policy_id), 0)::INTEGER AS policies_count,
            COALESCE(COUNT(se.payment_id) FILTER (WHERE se.category = 'RD'), 0)::INTEGER AS rd_installments_count
        FROM team_nodes tn
        LEFT JOIN public.profiles pr ON pr.id = tn.id
        LEFT JOIN selected_events se ON se.agent_id = tn.id
        GROUP BY tn.id, tn.depth, pr.name, pr.sponsor_code, pr.rank, pr.sponsor_id, pr.status
    )
    SELECT
        COALESCE((SELECT ROUND(SUM(total_business), 2) FROM agent_agg), 0),
        COALESCE((SELECT ROUND(SUM(total_business), 2) FROM agent_agg WHERE is_self), 0),
        COALESCE((SELECT ROUND(SUM(total_business), 2) FROM agent_agg WHERE NOT is_self), 0),
        COALESCE((SELECT ROUND(SUM(total_business), 2) FROM agent_agg WHERE depth = 1), 0),
        COALESCE((SELECT ROUND(SUM(rd_business), 2) FROM agent_agg), 0),
        COALESCE((SELECT ROUND(SUM(fd_business), 2) FROM agent_agg), 0),
        COALESCE((SELECT ROUND(SUM(pension_business), 2) FROM agent_agg), 0),
        COALESCE((SELECT ROUND(SUM(credit_amount), 2) FROM fresh_events), 0),
        COALESCE((SELECT COUNT(*) FROM agent_agg WHERE NOT is_self), 0)::INTEGER,
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'agent_id', aa.agent_id,
                    'name', aa.name,
                    'sponsor_code', aa.sponsor_code,
                    'rank', aa.rank,
                    'sponsor_id', aa.sponsor_id,
                    'depth', aa.depth,
                    'is_self', aa.is_self,
                    'status', aa.status,
                    'rd_business', aa.rd_business,
                    'fd_business', aa.fd_business,
                    'pension_business', aa.pension_business,
                    'total_business', aa.total_business,
                    'policies_count', aa.policies_count,
                    'rd_installments_count', aa.rd_installments_count
                )
                ORDER BY aa.is_self DESC, aa.depth ASC, aa.total_business DESC, aa.name ASC
            )
            FROM agent_agg aa
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', se.payment_id,
                    'payment_id', se.payment_id,
                    'policy_id', se.policy_id,
                    'agent_id', se.agent_id,
                    'agent_name', se.agent_name,
                    'agent_code', se.agent_code,
                    'policy_number', se.policy_number,
                    'customer_id', se.customer_id,
                    'customer_code', se.customer_code,
                    'customer_name', se.customer_name,
                    'plan_code', se.plan_code,
                    'category', se.category,
                    'installment_number', se.installment_number,
                    'business_date', se.business_date,
                    'month', se.biz_month,
                    'year', se.biz_year,
                    'credit_amount', se.credit_amount,
                    'status', se.payment_status
                )
                ORDER BY se.business_date DESC, se.credited_at DESC, se.installment_number DESC
            )
            FROM selected_events se
        ), '[]'::jsonb)
    INTO
        v_combined,
        v_personal,
        v_downline,
        v_direct,
        v_team_rd,
        v_team_fd,
        v_team_pens,
        v_fresh_team,
        v_downline_count,
        v_agents,
        v_items;

    RETURN jsonb_build_object(
        'root_agent_id', v_root_id,
        'month', p_month,
        'year', p_year,
        'fresh_month', v_fresh_month,
        'fresh_year', v_fresh_year,
        'combined_team_business', v_combined,
        'personal_business', v_personal,
        'downline_business', v_downline,
        'direct_team_business', v_direct,
        'team_rd_business', v_team_rd,
        'team_fd_business', v_team_fd,
        'team_pension_business', v_team_pens,
        'fresh_team_business', v_fresh_team,
        'team_member_count', v_downline_count,
        'agents', v_agents,
        'items', v_items
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Minimum Payout Threshold (₹100) + Accumulated Carry-Forward in Monthly
--    Payout Generation RPC
--    - Preserves all commission percentages, rank rules, TDS (5%), and
--      Admin Charge (5%) calculations.
--    - Preserves all existing payout records (never deletes or reduces them).
--    - Does NOT suppress, alter, or rewrite month/year of historical commissions.
--    - Accumulates eligible unpaid commission_ledger rows up to and including
--      (p_month, p_year) (i.e. ((year * 100) + month) <= (p_year * 100 + p_month))
--      where status = 'unpaid' AND payout_id IS NULL.
--    - Evaluates minimum ₹100.00 threshold against actual calculated payout
--      amount (net_amount = gross - 5% TDS - 5% Admin Charge).
--    - If accumulated net_amount < 100.00, skips payout creation and leaves all
--      commission_ledger entries untouched ('unpaid', payout_id IS NULL) so they
--      carry forward cleanly into future cycles.
--    - Links exact locked ledger row IDs to payouts.id via commission_ledger.payout_id
--      while preserving every entry's original source month & year.
--    - Transaction-safe (row-level locking) and idempotent (zero duplicate payouts
--      or double allocations across repeated runs).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.generate_monthly_payouts(
    p_month INTEGER,
    p_year INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    c_min_payout CONSTANT NUMERIC(12,2) := 100.00;
    v_target_ym INTEGER;
    v_created INTEGER := 0;
    v_updated INTEGER := 0;
    v_skipped INTEGER := 0;
    v_carried_forward_entries INTEGER := 0;
    v_agent_rec RECORD;
    v_existing RECORD;
    v_eligible_ids UUID[];
    v_unpaid_count INTEGER;
    v_prior_count INTEGER;
    v_unpaid_gross NUMERIC(12,2);
    v_combined_gross NUMERIC(12,2);
    v_tds NUMERIC(12,2);
    v_admin NUMERIC(12,2);
    v_net NUMERIC(12,2);
    v_new_payout_id UUID;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND NOT (COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false)) THEN
        RAISE EXCEPTION 'Unauthorized: only authorized administrators can generate payouts';
    END IF;

    IF p_month IS NULL OR p_month < 1 OR p_month > 12 OR p_year IS NULL OR p_year < 2000 THEN
        RAISE EXCEPTION 'Invalid payout cycle period: month=%, year=%', p_month, p_year;
    END IF;

    v_target_ym := (p_year * 100) + p_month;

    FOR v_agent_rec IN
        SELECT DISTINCT cl.agent_id
        FROM public.commission_ledger cl
        WHERE ((cl.year * 100) + cl.month) <= v_target_ym
          AND cl.status = 'unpaid'
          AND cl.payout_id IS NULL
          AND COALESCE(cl.amount, 0) > 0
        ORDER BY cl.agent_id
    LOOP
        -- Lock any existing payout row for this agent & cycle first
        SELECT *
        INTO v_existing
        FROM public.payouts p
        WHERE p.agent_id = v_agent_rec.agent_id
          AND p.month = p_month
          AND p.year = p_year
        ORDER BY p.generated_date DESC
        LIMIT 1
        FOR UPDATE;

        -- Immutable approved/paid payouts are never modified or duplicated;
        -- any late unpaid entries stay unpaid and carry forward to the next cycle.
        IF v_existing.id IS NOT NULL AND v_existing.status <> 'generated' THEN
            CONTINUE;
        END IF;

        -- Lock and capture exact eligible unpaid ledger rows up to target cycle
        -- (never touching future-month entries or already allocated/paid rows)
        WITH locked_rows AS (
            SELECT cl.id, cl.amount, cl.month, cl.year
            FROM public.commission_ledger cl
            WHERE cl.agent_id = v_agent_rec.agent_id
              AND ((cl.year * 100) + cl.month) <= v_target_ym
              AND cl.status = 'unpaid'
              AND cl.payout_id IS NULL
              AND COALESCE(cl.amount, 0) > 0
            ORDER BY cl.id
            FOR UPDATE
        )
        SELECT
            ARRAY_AGG(lr.id),
            COUNT(*)::INTEGER,
            COUNT(*) FILTER (WHERE ((lr.year * 100) + lr.month) < v_target_ym)::INTEGER,
            ROUND(COALESCE(SUM(lr.amount), 0)::NUMERIC, 2)
        INTO
            v_eligible_ids,
            v_unpaid_count,
            v_prior_count,
            v_unpaid_gross
        FROM locked_rows lr;

        IF v_unpaid_count IS NULL OR v_unpaid_count = 0 OR v_unpaid_gross <= 0 THEN
            CONTINUE;
        END IF;

        IF v_existing.id IS NULL THEN
            v_tds := ROUND(v_unpaid_gross * 0.05, 2);
            v_admin := ROUND(v_unpaid_gross * 0.05, 2);
            v_net := ROUND(v_unpaid_gross - v_tds - v_admin, 2);

            IF v_net < c_min_payout THEN
                v_skipped := v_skipped + 1;
                CONTINUE;
            END IF;

            INSERT INTO public.payouts (
                agent_id,
                month,
                year,
                policies_count,
                gross_amount,
                tds_amount,
                admin_charge,
                net_amount,
                status,
                generated_date
            )
            VALUES (
                v_agent_rec.agent_id,
                p_month,
                p_year,
                v_unpaid_count,
                v_unpaid_gross,
                v_tds,
                v_admin,
                v_net,
                'generated',
                NOW()
            )
            RETURNING id INTO v_new_payout_id;

            UPDATE public.commission_ledger
            SET status = 'allocated',
                payout_id = v_new_payout_id
            WHERE id = ANY(v_eligible_ids)
              AND status = 'unpaid'
              AND payout_id IS NULL;

            v_created := v_created + 1;
            v_carried_forward_entries := v_carried_forward_entries + COALESCE(v_prior_count, 0);

        ELSE
            -- Open 'generated' payout row for this cycle: merge additional eligible
            -- unpaid entries (including carried-forward balances) without creating
            -- a duplicate payout, only when combined actual net >= ₹100.00.
            v_combined_gross := ROUND(COALESCE(v_existing.gross_amount, 0)::NUMERIC + v_unpaid_gross, 2);
            v_tds := ROUND(v_combined_gross * 0.05, 2);
            v_admin := ROUND(v_combined_gross * 0.05, 2);
            v_net := ROUND(v_combined_gross - v_tds - v_admin, 2);

            IF v_net < c_min_payout THEN
                v_skipped := v_skipped + 1;
                CONTINUE;
            END IF;

            UPDATE public.payouts
            SET policies_count = COALESCE(policies_count, 0) + v_unpaid_count,
                gross_amount = v_combined_gross,
                tds_amount = v_tds,
                admin_charge = v_admin,
                net_amount = v_net
            WHERE id = v_existing.id;

            UPDATE public.commission_ledger
            SET status = 'allocated',
                payout_id = v_existing.id
            WHERE id = ANY(v_eligible_ids)
              AND status = 'unpaid'
              AND payout_id IS NULL;

            v_updated := v_updated + 1;
            v_carried_forward_entries := v_carried_forward_entries + COALESCE(v_prior_count, 0);
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'month', p_month,
        'year', p_year,
        'payouts_created', v_created,
        'payouts_updated', v_updated,
        'skipped_below_threshold', v_skipped,
        'carried_forward_entries', v_carried_forward_entries,
        'minimum_threshold', c_min_payout
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_agent_business_breakdown(UUID, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_team_business_breakdown(UUID, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.resolve_plan_category(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_agent_business_breakdown(UUID, INTEGER, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_team_business_breakdown(UUID, INTEGER, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) TO authenticated;

COMMIT;
