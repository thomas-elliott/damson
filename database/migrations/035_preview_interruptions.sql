BEGIN;

-- How many times the server stopped while this file's preview was rendering.
-- At the second, the file is marked failed instead of queued again, so a file
-- that runs the server out of memory stops being retried.
ALTER TABLE asset_files ADD COLUMN IF NOT EXISTS preview_interruptions integer NOT NULL DEFAULT 0;

COMMIT;
