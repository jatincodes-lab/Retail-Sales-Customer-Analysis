-- Adds optional per-customer registered sale discount overrides.
BEGIN;

ALTER TABLE customer
    ADD COLUMN IF NOT EXISTS individual_discount numeric(5,2)
    CHECK (individual_discount BETWEEN 0 AND 100);

COMMIT;
