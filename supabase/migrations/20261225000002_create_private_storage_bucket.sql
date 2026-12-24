-- File Drop: Private Supabase Storage bucket configuration.
--
-- Security decisions:
-- - public = false: objects are never reachable via public URLs.
-- - file_size_limit = 26214400 (25 MiB).
-- - allowed_mime_types excludes application/octet-stream, text/html, and image/svg+xml
--   so browsers cannot bypass MIME restrictions at the bucket layer. For .c/.cpp/.h
--   files whose browser MIME is empty or generic, the future Edge Function normalizes
--   the signed upload MIME to an approved text/x-c* or text/plain type and re-verifies
--   file contents after upload.
-- - Zero anon or authenticated RLS policies are created on storage.objects for this bucket.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'file-drop-private',
  'file-drop-private',
  false,
  26214400,
  ARRAY[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'image/png',
    'image/jpeg',
    'text/plain',
    'text/x-c',
    'text/x-csrc',
    'text/x-c++',
    'text/x-c++src',
    'text/x-chdr',
    'text/x-c++hdr',
    'application/zip',
    'application/x-zip-compressed'
  ]
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Ensure RLS stays enabled on storage.objects (default in Supabase).
-- Do NOT add anonymous or authenticated policies for bucket_id = 'file-drop-private'.
