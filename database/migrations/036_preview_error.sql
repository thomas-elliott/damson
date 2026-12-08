BEGIN;

-- Why a file's preview failed, for the user. Empty unless preview_status is
-- 'failed'.
ALTER TABLE asset_files ADD COLUMN IF NOT EXISTS preview_error text NOT NULL DEFAULT '';

COMMIT;
