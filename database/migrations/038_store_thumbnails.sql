BEGIN;

UPDATE assets a
SET thumbnail_object_key = i.object_key,
    thumbnail_content_type = i.content_type,
    thumbnail_from_store = true
FROM (
    SELECT DISTINCT ON (asset_id) asset_id, object_key, content_type
    FROM asset_images
    WHERE object_key <> ''
    ORDER BY asset_id, sort_order, id
) i
WHERE i.asset_id = a.id AND NOT a.thumbnail_from_store;

COMMIT;
