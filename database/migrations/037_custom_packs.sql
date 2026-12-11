BEGIN;

CREATE TABLE IF NOT EXISTS pack_sessions (
    id bigserial PRIMARY KEY,
    library_id bigint NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'open',
    name text NOT NULL,
    tag_paths jsonb NOT NULL,
    remove_ids jsonb NOT NULL,
    target_asset_id bigint,
    base_version_id bigint,
    asset_id bigint,
    version_id bigint,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pack_sessions_expiry ON pack_sessions(expires_at) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS pack_files (
    id bigserial PRIMARY KEY,
    pack_session_id bigint NOT NULL REFERENCES pack_sessions(id) ON DELETE CASCADE,
    relative_path text NOT NULL,
    content_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
    object_key text NOT NULL DEFAULT '',
    UNIQUE (pack_session_id, relative_path)
);

CREATE INDEX IF NOT EXISTS pack_files_blob ON pack_files(object_key) WHERE object_key <> '';

ALTER TABLE upload_sessions ADD COLUMN IF NOT EXISTS pack_file_id bigint REFERENCES pack_files(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS upload_sessions_pack_file ON upload_sessions(pack_file_id) WHERE pack_file_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS pack_download_tickets (
    token_hash text PRIMARY KEY,
    library_id bigint NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    asset_version_id bigint NOT NULL REFERENCES asset_versions(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pack_download_expiry ON pack_download_tickets(expires_at);

COMMIT;
