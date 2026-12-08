-- ============================================================================
-- APEX PERFORMANCE PORTAL — NEW MDA COMMISSION RATES (RANKS 1–10, JJ PRODUCTS)
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-08 (IST)
-- Prerequisite: 20261208_jj_product_codes.sql (policies.product_code)
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Source: "APEX MULTISOLUTION — Marketing Development Allowance" sheet.
--   The sheet gives each rank's OWN share. The engine is differential
--   (each upline earns its rate minus the highest rate already paid below),
--   so rates are stored as running totals: AO = AO share, AM = AO + AM share, ...
--   Example (JJMWP 1 Year, ₹10,000 by an AO): AO 5% = ₹500, AM 2% = ₹200,
--   ADM 1% = ₹100, ... An AM selling directly earns 5% + 2% = 7%.
--
--   JJMWP (RD)   : year 1 rate, then "2–N year" rate for later policy years
--                  (installments 13+), per tenure 1–5 years.
--   JJLP  (RD)   : one rate for every installment (24 / 36 months).
--   JJCFP (RD)   : one rate for every installment (36 months).
--   JJSD  (FD)   : one rate on the deposit, by tenure 1–5 years.
--   JJGLMP(PENS) : one rate on the deposit, by tenure 1–5 years.
--
-- Stored in commission_master under plan_code '<PRODUCT>-<N>Y' (e.g. JJMWP-3Y).
-- Ranks 11–18 keep their CURRENT own share (read from the existing RD / FD /
-- PENS rows of commission_master, which store each rank's own share) and are
-- stacked on top of the rank-10 running total, so e.g. an SED above a full
-- rank 1–10 chain still earns its 0.45%.
-- record_payment_and_commission uses these <PRODUCT>-<N>Y rates when present.
-- Existing policies (product_code NULL) use RD->JJMWP, FD->JJSD, PENS->JJGLMP.
-- Already-recorded commission_ledger rows are NOT changed.
-- Safe & idempotent: may be re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Rate sheet (own share % per rank 1..10, in rank order AO..ED)
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE _mda_sheet (
    product   TEXT,
    term      INT,
    year_from INT,
    year_to   INT,
    shares    NUMERIC[]
) ON COMMIT DROP;

INSERT INTO _mda_sheet (product, term, year_from, year_to, shares) VALUES
    -- JJ Monthly Wealth Plan (RD)
    ('JJMWP',  1, 1, 1, ARRAY[ 5.00, 2.00, 1.00, 0.50, 0.40, 0.30, 0.25, 0.20, 0.10, 0.10]),
    ('JJMWP',  2, 1, 1, ARRAY[ 7.00, 2.50, 1.00, 0.50, 0.50, 0.40, 0.30, 0.20, 0.20, 0.15]),
    ('JJMWP',  2, 2, 2, ARRAY[ 5.00, 1.00, 1.00, 0.30, 0.25, 0.20, 0.10, 0.10, 0.10, 0.10]),
    ('JJMWP',  3, 1, 1, ARRAY[ 9.00, 3.00, 1.00, 0.75, 0.50, 0.40, 0.30, 0.20, 0.10, 0.10]),
    ('JJMWP',  3, 2, 3, ARRAY[ 5.00, 2.00, 1.00, 0.40, 0.35, 0.25, 0.20, 0.15, 0.15, 0.10]),
    ('JJMWP',  4, 1, 1, ARRAY[11.00, 4.00, 1.00, 0.75, 0.50, 0.40, 0.30, 0.20, 0.20, 0.15]),
    ('JJMWP',  4, 2, 4, ARRAY[ 6.00, 2.00, 1.00, 0.80, 0.50, 0.45, 0.35, 0.15, 0.15, 0.10]),
    ('JJMWP',  5, 1, 1, ARRAY[12.00, 4.00, 2.00, 1.00, 0.50, 0.40, 0.30, 0.25, 0.20, 0.20]),
    ('JJMWP',  5, 2, 5, ARRAY[ 6.00, 2.00, 1.00, 1.00, 0.50, 0.50, 0.50, 0.25, 0.20, 0.10]),
    -- JJ Smart Deposit (FD) — single deposit, policy_year = term
    ('JJSD',   1, 1, 1, ARRAY[ 6.00, 2.00, 1.50, 0.70, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50]),
    ('JJSD',   2, 2, 2, ARRAY[ 7.00, 2.25, 1.75, 0.70, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50]),
    ('JJSD',   3, 3, 3, ARRAY[ 8.00, 2.50, 1.80, 1.00, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50]),
    ('JJSD',   4, 4, 4, ARRAY[ 9.00, 2.50, 2.00, 1.00, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50]),
    ('JJSD',   5, 5, 5, ARRAY[10.00, 3.00, 2.00, 1.00, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50]),
    -- JJ Golden Life Monthly Plan (Pension) — single deposit, policy_year = term
    ('JJGLMP', 1, 1, 1, ARRAY[ 3.00, 1.00, 1.00, 0.50, 0.50, 0.50, 0.40, 0.40, 0.40, 0.30]),
    ('JJGLMP', 2, 2, 2, ARRAY[ 4.00, 1.50, 1.00, 1.00, 0.50, 0.50, 0.50, 0.50, 0.40, 0.30]),
    ('JJGLMP', 3, 3, 3, ARRAY[ 5.00, 1.75, 1.50, 1.00, 0.50, 0.50, 0.50, 0.40, 0.30, 0.30]),
    ('JJGLMP', 4, 4, 4, ARRAY[ 6.00, 2.00, 1.50, 1.00, 1.00, 0.50, 0.50, 0.50, 0.40, 0.30]),
    ('JJGLMP', 5, 5, 5, ARRAY[ 7.00, 2.00, 1.50, 1.25, 1.00, 1.00, 0.50, 0.50, 0.50, 0.50]),
    -- JJ Lakh Pati Plus (RD) — same rate for every installment
    ('JJLP',   2, 1, 2, ARRAY[ 7.00, 2.50, 1.00, 0.50, 0.50, 0.40, 0.30, 0.20, 0.20, 0.15]),
    ('JJLP',   3, 1, 3, ARRAY[ 9.00, 3.00, 1.00, 0.75, 0.50, 0.40, 0.30, 0.20, 0.10, 0.10]),
    -- JJ Child Future Plan (RD, 36 months) — same rate for every installment
    ('JJCFP',  3, 1, 3, ARRAY[11.00, 4.00, 1.00, 0.75, 0.50, 0.40, 0.30, 0.20, 0.20, 0.15]);

-- Expand to one row per plan / policy year / rank, as running totals
CREATE TEMP TABLE _mda_rates ON COMMIT DROP AS
SELECT
    s.product || '-' || s.term || 'Y'                            AS plan_code,
    y                                                            AS policy_year,
    u.rank_level::INT                                            AS rank_level,
    (ARRAY['AO','AM','ADM','DM','SDM','CM','AGM','GM','ZM','ED'])[u.rank_level] AS rank_code,
    u.share                                                      AS share_pct,
    SUM(u.share) OVER (PARTITION BY s.product, s.term, y ORDER BY u.rank_level) / 100.0 AS commission_rate
FROM _mda_sheet s
CROSS JOIN LATERAL generate_series(s.year_from, s.year_to) AS y
CROSS JOIN LATERAL unnest(s.shares) WITH ORDINALITY AS u(share, rank_level);

-- Ranks 11–18: current own share from the existing plan rows for the same
-- category / tenure / policy year (preferring RD3Y, then RD-3Y, then RD),
-- stacked on top of the new rank-10 running total.
INSERT INTO _mda_rates (plan_code, policy_year, rank_level, rank_code, share_pct, commission_rate)
SELECT t.plan_code,
       t.policy_year,
       o.rank_level,
       (ARRAY['AO','AM','ADM','DM','SDM','CM','AGM','GM','ZM','ED','SED','MD','CMD','AVP','VP','SVP','EVP','MGD'])[o.rank_level],
       o.commission_rate * 100,
       t.rank10_total + SUM(o.commission_rate) OVER (PARTITION BY t.plan_code, t.policy_year ORDER BY o.rank_level)
FROM (
    SELECT r.plan_code,
           r.policy_year,
           r.commission_rate AS rank10_total,
           CASE split_part(r.plan_code, '-', 1)
               WHEN 'JJSD' THEN 'FD' WHEN 'JJGLMP' THEN 'PENS' ELSE 'RD' END AS cat,
           substring(r.plan_code FROM '-([0-9]+)Y$')::INT AS term
    FROM _mda_rates r
    WHERE r.rank_level = 10
) t
CROSS JOIN LATERAL (
    SELECT src.code, src.yr
    FROM (
        SELECT UPPER(BTRIM(cm.plan_code)) AS code,
               cm.policy_year AS yr,
               CASE UPPER(BTRIM(cm.plan_code))
                   WHEN t.cat || t.term || 'Y'       THEN 1
                   WHEN t.cat || '-' || t.term || 'Y' THEN 2
                   WHEN t.cat                          THEN 3
               END AS code_priority,
               CASE WHEN cm.policy_year = t.policy_year THEN 1 ELSE 2 END AS year_priority
        FROM public.commission_master cm
        WHERE cm.rank_level BETWEEN 11 AND 18
          AND UPPER(BTRIM(cm.plan_code)) IN (t.cat || t.term || 'Y', t.cat || '-' || t.term || 'Y', t.cat)
          AND (cm.policy_year = t.policy_year OR cm.policy_year = 1)
    ) src
    ORDER BY src.code_priority, src.year_priority
    LIMIT 1
) best
JOIN public.commission_master o
  ON UPPER(BTRIM(o.plan_code)) = best.code
 AND o.policy_year = best.yr
 AND o.rank_level BETWEEN 11 AND 18;

-- ----------------------------------------------------------------------------
-- 2. Upsert into commission_master (rank_level written only if it is a normal column)
-- ----------------------------------------------------------------------------
DO $mda$
DECLARE
    v_rank_level_writable BOOLEAN;
BEGIN
    SELECT COALESCE(a.attgenerated = '', TRUE)
    INTO v_rank_level_writable
    FROM pg_attribute a
    WHERE a.attrelid = 'public.commission_master'::regclass
      AND a.attname = 'rank_level'
      AND NOT a.attisdropped;

    IF v_rank_level_writable IS NULL THEN
        RAISE EXCEPTION 'commission_master.rank_level column not found';
    END IF;

    IF v_rank_level_writable THEN
        INSERT INTO public.commission_master (plan_code, policy_year, rank_code, rank_level, commission_rate)
        SELECT plan_code, policy_year, rank_code, rank_level, commission_rate FROM _mda_rates
        ON CONFLICT (plan_code, policy_year, rank_code)
        DO UPDATE SET commission_rate = EXCLUDED.commission_rate, rank_level = EXCLUDED.rank_level;
    ELSE
        INSERT INTO public.commission_master (plan_code, policy_year, rank_code, commission_rate)
        SELECT plan_code, policy_year, rank_code, commission_rate FROM _mda_rates
        ON CONFLICT (plan_code, policy_year, rank_code)
        DO UPDATE SET commission_rate = EXCLUDED.commission_rate;
    END IF;
END
$mda$;

-- ----------------------------------------------------------------------------
-- 3. Payment & commission engine: use JJ product rates for ranks 1–10
--    (identical to 20261204 hardening version except the rate lookup)
-- ----------------------------------------------------------------------------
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

    -- JJ product commission rates (<PRODUCT>-<N>Y rows; ranks 1-10 from the MDA sheet, 11-18 current shares)
    v_category TEXT;
    v_product TEXT;
    v_comm_code TEXT;
    v_use_product_rates BOOLEAN := FALSE;
    v_old_policy_year INT;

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

        -- Legacy plan_code rates (used for ranks 11-18, and for everything when no product rates exist)
        v_old_policy_year := v_policy_year;
        IF NOT v_is_rd AND v_old_policy_year <> 1 AND NOT EXISTS (
            SELECT 1 FROM public.commission_master
            WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(v_policy.plan_code))
              AND policy_year = v_old_policy_year
        ) THEN
            -- Safety fallback to policy_year = 1 if a non-RD plan has no rows at its term year
            v_old_policy_year := 1;
        END IF;

        -- JJ product rates: key = <product>-<term>Y (e.g. JJMWP-3Y, JJLP-2Y, JJSD-5Y, JJGLMP-4Y).
        -- Policies without product_code use the category default (RD->JJMWP, FD->JJSD, PENS->JJGLMP).
        v_category := CASE WHEN v_is_pension THEN 'PENS' WHEN v_is_rd THEN 'RD' ELSE 'FD' END;
        v_product := UPPER(NULLIF(BTRIM(COALESCE(v_policy.product_code, '')), ''));
        IF v_product IS NULL THEN
            v_product := CASE v_category WHEN 'RD' THEN 'JJMWP' WHEN 'FD' THEN 'JJSD' ELSE 'JJGLMP' END;
        END IF;
        v_comm_code := v_product || '-' || v_term_years || 'Y';

        SELECT EXISTS (
            SELECT 1 FROM public.commission_master
            WHERE UPPER(TRIM(plan_code)) = v_comm_code
              AND policy_year = v_policy_year
              AND rank_level <= 10
        ) INTO v_use_product_rates;

        IF v_use_product_rates THEN
            SELECT COALESCE(SUM(commission_rate), 0) INTO v_max_pool
            FROM public.commission_master
            WHERE UPPER(TRIM(plan_code)) = v_comm_code
              AND policy_year = v_policy_year;
        ELSE
            v_policy_year := v_old_policy_year;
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
                IF v_use_product_rates THEN
                    SELECT commission_rate INTO v_rank_rate
                    FROM public.commission_master
                    WHERE UPPER(TRIM(plan_code)) = v_comm_code
                      AND policy_year = v_policy_year
                      AND rank_level = v_curr_rank;
                ELSE
                    SELECT commission_rate INTO v_rank_rate
                    FROM public.commission_master
                    WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(v_policy.plan_code))
                      AND policy_year = v_old_policy_year
                      AND rank_level = v_curr_rank;
                END IF;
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

REVOKE ALL ON FUNCTION public.record_payment_and_commission(UUID, NUMERIC, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, TEXT, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_and_commission(UUID, NUMERIC, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, CHARACTER VARYING, TEXT, TIMESTAMP WITH TIME ZONE) TO authenticated;

COMMIT;

-- ----------------------------------------------------------------------------
-- 4. Check: own share per rank (should match the sheet) for 1-Year JJMWP
-- ----------------------------------------------------------------------------
SELECT plan_code, policy_year, rank_level, rank_code,
       ROUND((commission_rate - COALESCE(LAG(commission_rate) OVER (PARTITION BY plan_code, policy_year ORDER BY rank_level), 0)) * 100, 2) AS own_share_pct,
       ROUND(commission_rate * 100, 2) AS stored_running_total_pct
FROM public.commission_master
WHERE plan_code = 'JJMWP-1Y' AND policy_year = 1
ORDER BY rank_level;
