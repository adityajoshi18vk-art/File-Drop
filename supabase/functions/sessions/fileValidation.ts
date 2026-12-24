/**
 * Authoritative server-side file validation, filename sanitization, and
 * magic-byte / content inspection.
 *
 * Known limitations of signature inspection (documented in docs/SECURITY.md):
 * - Complex Office formats (DOCX, PPTX, XLSX) are ZIP archives containing XML.
 *   Checking ZIP headers plus expected entry-name prefixes (`word/`, `ppt/`, `xl/`,
 *   `[Content_Types].xml`) catches renamed executables and plain ZIPs, but does NOT
 *   perform full OOXML schema parsing, macro scanning, or zip-bomb expansion limits.
 * - PDF signature checks (`%PDF-`) do not inspect embedded JavaScript or active content.
 * - Polyglot files (valid header + trailing payload) cannot be fully eliminated without
 *   deep format re-encoding or sandboxed antivirus scanning.
 */

export const MAX_FILE_SIZE_BYTES = 26_214_400; // 25 MiB
export const MAX_FILENAME_LENGTH = 255;

const CORE_ALLOWED_EXTENSIONS: readonly string[] = [
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'png',
  'jpg',
  'jpeg',
  'txt',
  'c',
  'cpp',
  'h',
];

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['txt', 'c', 'cpp', 'h']);
const OFFICE_MARKERS: Record<string, string> = {
  docx: 'word/',
  pptx: 'ppt/',
  xlsx: 'xl/',
};

const EXTENSION_MIME_MAP: Record<string, readonly string[]> = {
  pdf: ['application/pdf'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  txt: ['text/plain'],
  c: ['text/plain', 'text/x-c', 'text/x-csrc'],
  cpp: ['text/plain', 'text/x-c++', 'text/x-c++src'],
  h: ['text/plain', 'text/x-chdr', 'text/x-c++hdr'],
  zip: ['application/zip', 'application/x-zip-compressed'],
};

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/; // eslint-disable-line no-control-regex
const PATH_SEPARATOR_RE = /[/\\]/;

export interface FileValidationError {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export interface UploadMetadataSuccess {
  readonly ok: true;
  readonly sanitizedName: string;
  readonly extension: string;
  readonly canonicalMimeType: string;
  readonly fileSize: number;
}

export type UploadMetadataResult = UploadMetadataSuccess | FileValidationError;

export interface ContentInspectionSuccess {
  readonly ok: true;
  readonly actualSize: number;
  readonly verifiedMimeType: string;
}

export type ContentInspectionResult = ContentInspectionSuccess | FileValidationError;

export function getExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === filename.length - 1) {
    return '';
  }
  return filename.slice(lastDot + 1).toLowerCase();
}

export function getAllowedExtensions(allowZip: boolean): readonly string[] {
  return allowZip ? [...CORE_ALLOWED_EXTENSIONS, 'zip'] : CORE_ALLOWED_EXTENSIONS;
}

/**
 * Validates and preserves safe display characters (including spaces and Unicode)
 * while rejecting path traversal, control characters, quotes, and reserved names.
 */
export function sanitizeAndValidateFilename(
  rawName: unknown,
):
  | { readonly ok: true; readonly sanitizedName: string; readonly extension: string }
  | FileValidationError {
  if (typeof rawName !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILENAME',
      message: 'File name must be a non-empty string.',
    };
  }

  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > MAX_FILENAME_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILENAME',
      message: 'File name is empty or exceeds 255 characters.',
    };
  }

  if (
    CONTROL_CHAR_RE.test(rawName) ||
    PATH_SEPARATOR_RE.test(rawName) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    rawName.endsWith('.') ||
    rawName.endsWith(' ') ||
    WINDOWS_RESERVED_NAME_RE.test(trimmed)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILENAME',
      message: 'File name contains invalid characters or path segments.',
    };
  }

  // Strip quotes/semicolons that could interfere with legacy Content-Disposition parsers.
  const sanitized = trimmed.replace(/[";]/g, '_');
  const extension = getExtension(sanitized);
  if (!extension) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_FILE_TYPE',
      message: 'File must have an approved extension.',
    };
  }

  return { ok: true, sanitizedName: sanitized, extension };
}

/**
 * Produces a safe filename for `Content-Disposition: attachment` download headers.
 * Preserves spaces and Unicode characters while neutralizing header injection.
 */
export function sanitizeDownloadFilename(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001F\u007F/\\";]/g, '_') // eslint-disable-line no-control-regex
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned) {
    return 'file-drop-download';
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH);
}

/**
 * Validates declared upload metadata before issuing a signed upload URL.
 */
export function validateUploadMetadata(
  rawName: unknown,
  rawSize: unknown,
  rawMimeType: unknown,
  allowZip: boolean,
): UploadMetadataResult {
  const nameCheck = sanitizeAndValidateFilename(rawName);
  if (!nameCheck.ok) {
    return nameCheck;
  }

  const allowedExtensions = getAllowedExtensions(allowZip);
  if (!allowedExtensions.includes(nameCheck.extension)) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_FILE_TYPE',
      message: allowZip
        ? 'Allowed file types are PDF, DOCX, PPTX, XLSX, PNG, JPG, TXT, C, CPP, H, and ZIP.'
        : 'Allowed file types are PDF, DOCX, PPTX, XLSX, PNG, JPG, TXT, C, CPP, and H.',
    };
  }

  if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILE_SIZE',
      message: 'File size must be a positive integer in bytes.',
    };
  }

  if (rawSize > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: 'Choose a file of 25 MB or less.',
    };
  }

  const expectedMimes = EXTENSION_MIME_MAP[nameCheck.extension] ?? [];
  const declaredMime = typeof rawMimeType === 'string' ? rawMimeType.trim().toLowerCase() : '';

  // Browsers often omit MIME or send empty string for .c/.cpp/.h files.
  let canonicalMimeType: string;
  if (!declaredMime && TEXT_EXTENSIONS.has(nameCheck.extension)) {
    canonicalMimeType = expectedMimes[0] ?? 'text/plain';
  } else if (expectedMimes.includes(declaredMime)) {
    canonicalMimeType = expectedMimes[0] ?? declaredMime;
  } else {
    return {
      ok: false,
      status: 400,
      code: 'MIME_TYPE_MISMATCH',
      message: 'The file MIME type does not match its extension.',
    };
  }

  return {
    ok: true,
    sanitizedName: nameCheck.sanitizedName,
    extension: nameCheck.extension,
    canonicalMimeType,
    fileSize: rawSize,
  };
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function hasExecutableSignature(bytes: Uint8Array): boolean {
  return (
    startsWithBytes(bytes, [0x4d, 0x5a]) || // PE/EXE ("MZ")
    startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) || // Mach-O 32
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) || // Mach-O 64
    startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe]) || // Mach-O 64 LE
    startsWithBytes(bytes, [0xca, 0xfe, 0xba, 0xbe]) || // Java class / Fat Mach-O
    startsWithBytes(bytes, [0x23, 0x21]) // Shebang script (#!)
  );
}

function containsAsciiNeedle(bytes: Uint8Array, needle: string): boolean {
  const haystack = new TextDecoder('latin1').decode(bytes);
  return haystack.includes(needle);
}

/**
 * Inspects actual stored bytes after upload to verify size, format signature,
 * and UTF-8 validity for text/source files. Never trusts client-declared values.
 */
export function inspectUploadedBytes(
  bytes: Uint8Array,
  filename: string,
  declaredMimeType: string,
  allowZip: boolean,
): ContentInspectionResult {
  if (bytes.byteLength <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_FILE',
      message: 'The uploaded file is empty.',
    };
  }

  if (bytes.byteLength > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: 'The uploaded file exceeds the 25 MB limit.',
    };
  }

  const extension = getExtension(filename);
  const allowed = getAllowedExtensions(allowZip);
  if (!extension || !allowed.includes(extension)) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_FILE_TYPE',
      message: 'The uploaded file type is not permitted.',
    };
  }

  const expectedMimes = EXTENSION_MIME_MAP[extension] ?? [];
  if (!expectedMimes.includes(declaredMimeType.toLowerCase())) {
    return {
      ok: false,
      status: 400,
      code: 'MIME_TYPE_MISMATCH',
      message: 'Stored MIME type does not match the permitted extension.',
    };
  }

  // Reject executable headers universally.
  if (hasExecutableSignature(bytes)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILE_SIGNATURE',
      message: 'The file content appears to be an executable and was rejected.',
    };
  }

  if (extension === 'pdf') {
    if (!startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: 'The file content does not match a valid PDF document.',
      };
    }
    return { ok: true, actualSize: bytes.byteLength, verifiedMimeType: 'application/pdf' };
  }

  if (extension === 'png') {
    if (!startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: 'The file content does not match a valid PNG image.',
      };
    }
    return { ok: true, actualSize: bytes.byteLength, verifiedMimeType: 'image/png' };
  }

  if (extension === 'jpg' || extension === 'jpeg') {
    if (!startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: 'The file content does not match a valid JPEG image.',
      };
    }
    return { ok: true, actualSize: bytes.byteLength, verifiedMimeType: 'image/jpeg' };
  }

  if (extension === 'docx' || extension === 'pptx' || extension === 'xlsx') {
    const isZipHeader = startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]);
    const marker = OFFICE_MARKERS[extension] ?? '';
    if (
      !isZipHeader ||
      !containsAsciiNeedle(bytes, marker) ||
      !containsAsciiNeedle(bytes, '[Content_Types].xml')
    ) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: `The file content does not match a valid ${extension.toUpperCase()} document.`,
      };
    }
    return {
      ok: true,
      actualSize: bytes.byteLength,
      verifiedMimeType: expectedMimes[0] ?? declaredMimeType,
    };
  }

  if (extension === 'zip') {
    const validZip =
      startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08]);
    if (!validZip) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: 'The file content does not match a valid ZIP archive.',
      };
    }
    return { ok: true, actualSize: bytes.byteLength, verifiedMimeType: 'application/zip' };
  }

  if (TEXT_EXTENSIONS.has(extension)) {
    // Reject binary PDF masquerading as text/code.
    if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FILE_SIGNATURE',
        message: 'Binary PDF content cannot be uploaded as a text or source file.',
      };
    }

    // Reject NUL bytes and disallowed C0 control chars (allow tab=9, LF=10, CR=13).
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i] ?? 0;
      if (byte === 0 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_TEXT_CONTENT',
          message: 'Text and source files must contain valid plain UTF-8 text.',
        };
      }
    }

    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TEXT_CONTENT',
        message: 'Text and source files must be valid UTF-8 encoded text.',
      };
    }

    return { ok: true, actualSize: bytes.byteLength, verifiedMimeType: 'text/plain' };
  }

  return {
    ok: false,
    status: 400,
    code: 'UNSUPPORTED_FILE_TYPE',
    message: 'The uploaded file type is not permitted.',
  };
}
