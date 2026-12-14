ALTER TABLE "np_raw_document"
  ADD COLUMN "publisherName" TEXT,
  ADD COLUMN "contentStatus" TEXT;

UPDATE "np_raw_document"
SET "publisherName" = regexp_replace(split_part(url, '/', 3), '^www\.', ''),
    "contentStatus" = 'snippet_only'
WHERE "sourceId" LIKE 'brave-%'
  AND url LIKE 'https://%';
