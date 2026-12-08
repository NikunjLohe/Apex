-- ============================================================================
-- APEX PERFORMANCE PORTAL — JJ PRODUCT NAMES ON POLICIES
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-08 (IST)
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Purpose:
--   Adds the customer-facing JJ product chosen at enrollment:
--     JJMWP  JJ Monthly Wealth Plan        RD    1–5 years
--     JJLP   JJ Lakh Pati Plus             RD    2 or 3 years
--     JJCFP  JJ Child Future Plan          RD    3 years
--     JJSD   JJ Smart Deposit              FD    1–5 years
--     JJGLMP JJ Golden Life Monthly Plan   PENS  1–5 years
--
--   Strictly additive & display-only:
--   - plan_code / plan_type are NOT changed, so commission_master lookups,
--     MFA, CMD, business breakdowns and payouts behave exactly as before.
--   - Existing policies keep product_code = NULL; the app shows the default
--     product for their category (RD -> JJMWP, FD -> JJSD, PENS -> JJGLMP).
--     No UPDATE is run on existing policies (avoids firing MFA/CMD sync
--     triggers and touching locked financial years).
-- Safe & Idempotent: may be re-run.
-- ============================================================================

BEGIN;

ALTER TABLE public.policies
    ADD COLUMN IF NOT EXISTS product_code TEXT;

COMMENT ON COLUMN public.policies.product_code IS
    'Customer-facing JJ product (JJMWP, JJLP, JJCFP, JJSD, JJGLMP). Display only; NULL = category default.';

ALTER TABLE public.policies
    DROP CONSTRAINT IF EXISTS policies_product_code_valid;

-- Product must be known, must belong to the policy's category, and must use an
-- allowed tenure (years parsed from the trailing "<n>Y" of plan_code, falling
-- back to policy_year).
ALTER TABLE public.policies
    ADD CONSTRAINT policies_product_code_valid CHECK (
        product_code IS NULL
        OR (
            CASE
                WHEN UPPER(COALESCE(plan_type::text, '')) LIKE 'PENS%' OR UPPER(COALESCE(plan_code::text, '')) LIKE 'PENS%' THEN 'PENS'
                WHEN UPPER(COALESCE(plan_type::text, '')) LIKE 'FD%'   OR UPPER(COALESCE(plan_code::text, '')) LIKE 'FD%'   THEN 'FD'
                ELSE 'RD'
            END,
            product_code,
            COALESCE(
                NULLIF(SUBSTRING(UPPER(COALESCE(plan_code::text, '')) FROM '([0-9]+)Y$'), '')::INTEGER,
                policy_year
            )
        ) IN (
            ('RD',   'JJMWP',  1), ('RD',   'JJMWP',  2), ('RD',   'JJMWP',  3), ('RD',   'JJMWP',  4), ('RD',   'JJMWP',  5),
            ('RD',   'JJLP',   2), ('RD',   'JJLP',   3),
            ('RD',   'JJCFP',  3),
            ('FD',   'JJSD',   1), ('FD',   'JJSD',   2), ('FD',   'JJSD',   3), ('FD',   'JJSD',   4), ('FD',   'JJSD',   5),
            ('PENS', 'JJGLMP', 1), ('PENS', 'JJGLMP', 2), ('PENS', 'JJGLMP', 3), ('PENS', 'JJGLMP', 4), ('PENS', 'JJGLMP', 5)
        )
    );

CREATE INDEX IF NOT EXISTS idx_policies_product_code ON public.policies (product_code);

COMMIT;
