BEGIN;

ALTER TABLE assets
    ADD COLUMN IF NOT EXISTS thumbnail_stand_in boolean NOT NULL DEFAULT false;

WITH matched AS (
    SELECT id,
        source_metadata_json->'metadata'->'image_urls' AS image_urls,
        lower(source_metadata_json->'metadata'->>'store_id') AS store_id,
        regexp_replace(regexp_replace(lower(btrim(source_url)), '[?#].*$', ''), '^https?://(www\.)?|/+$', '', 'g') AS link,
        regexp_replace(regexp_replace(lower(btrim(source_metadata_json->>'listing_url')), '[?#].*$', ''), '^https?://(www\.)?|/+$', '', 'g') AS listing
    FROM assets
    WHERE NOT thumbnail_from_store
), first_image AS (
    SELECT DISTINCT ON (i.asset_id) i.asset_id, i.object_key, i.content_type
    FROM asset_images i
    JOIN matched m ON m.id = i.asset_id
    WHERE i.object_key <> ''
        AND m.image_urls @> to_jsonb(i.source_url)
        AND (
            COALESCE(m.link, '') = ''
            OR m.link = m.listing
            OR (
                m.store_id <> ''
                AND split_part(m.link, '/', 1) = split_part(m.listing, '/', 1)
                AND right(m.link, length(m.store_id) + 1) IN ('-' || m.store_id, '/' || m.store_id)
            )
        )
    ORDER BY i.asset_id, i.sort_order, i.id
)
UPDATE assets a
SET thumbnail_object_key = i.object_key,
    thumbnail_content_type = i.content_type,
    thumbnail_from_store = true,
    thumbnail_stand_in = true
FROM first_image i
WHERE i.asset_id = a.id AND NOT a.thumbnail_from_store;

COMMIT;
