-- File Drop: Disable ZIP uploads by default at the Storage bucket layer.
--
-- ZIP archives cannot be reliably inspected without full decompression and
-- carry heightened malware/zip-bomb risks. Re-enable only with explicit approval.

UPDATE storage.buckets
SET allowed_mime_types = ARRAY[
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
  'text/x-c++hdr'
]
WHERE id = 'file-drop-private';
