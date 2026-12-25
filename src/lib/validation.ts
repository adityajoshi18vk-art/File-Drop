import type { PreviewFile } from '../types/transfer';
import { getFileExtension } from '../utils/format';
import { isSafeHttpUrl } from '../utils/safeLinks';

/**
 * UX-ONLY client-side validation.
 * These checks give immediate feedback in the browser, but they are NOT a security
 * boundary. The server must re-validate every rule (size, extension, MIME, magic bytes,
 * filename, and content length) before accepting or serving any file.
 */

export const MAX_FILE_SIZE_BYTES = 26_214_400; // 25 MiB
export const MAX_FILENAME_LENGTH = 255;
export const MAX_TEXT_SNIPPET_LENGTH = 20_000;

export const APPROVED_FILE_EXTENSIONS: readonly string[] = [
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

export const APPROVED_TYPES_SUMMARY = 'PDF, DOCX, PPTX, XLSX, PNG, JPG, TXT, C, CPP, H';

const BLOCKED_MIME_TYPES: readonly string[] = [
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-executable',
  'application/x-sh',
  'application/javascript',
  'text/javascript',
];

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Reject ASCII C0/DEL, C1 controls (U+0080–U+009F), and Unicode bidi/RLO overrides.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/; // eslint-disable-line no-control-regex
const PATH_SEPARATOR_RE = /[/\\]/;

export type ValidationErrorCode =
  | 'EMPTY_SELECTION'
  | 'EMPTY_FILE'
  | 'INVALID_FILENAME'
  | 'UNSUPPORTED_FILE_TYPE'
  | 'FILE_TOO_LARGE'
  | 'EMPTY_TEXT'
  | 'TEXT_TOO_LONG'
  | 'UNSUPPORTED_URL_SCHEME';

export interface ValidationFailure {
  readonly ok: false;
  readonly code: ValidationErrorCode;
  readonly title: string;
  readonly message: string;
  readonly nextStep: string;
}

export interface FileValidationSuccess {
  readonly ok: true;
  readonly file: PreviewFile;
}

export type FileValidationResult = FileValidationSuccess | ValidationFailure;

export interface TextValidationSuccess {
  readonly ok: true;
  readonly text: string;
}

export type TextValidationResult = TextValidationSuccess | ValidationFailure;

export function validateFilename(name: string): ValidationFailure | null {
  const trimmed = name.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'Invalid file name',
      message: 'The selected file does not have a valid name.',
      nextStep: 'Rename the file using standard letters, numbers, spaces, or dashes and try again.',
    };
  }

  if (trimmed.length > MAX_FILENAME_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'File name is too long',
      message: `File names must be ${MAX_FILENAME_LENGTH} characters or fewer.`,
      nextStep: 'Shorten the file name and select the file again.',
    };
  }

  if (CONTROL_CHAR_RE.test(name)) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'Invalid characters in file name',
      message: 'The file name contains control characters that cannot be accepted.',
      nextStep: 'Rename the file and select it again.',
    };
  }

  if (PATH_SEPARATOR_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'Invalid file name',
      message: 'File names cannot include folder paths or parent directory segments.',
      nextStep: 'Rename the file without slashes or consecutive dots and try again.',
    };
  }

  if (name.endsWith('.') || name.endsWith(' ')) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'Invalid file name ending',
      message: 'File names cannot end with a dot or a space.',
      nextStep: 'Rename the file and select it again.',
    };
  }

  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_FILENAME',
      title: 'Reserved file name',
      message: 'This file name is reserved by Windows and cannot be saved safely on lab computers.',
      nextStep: 'Rename the file (for example, add a prefix) and select it again.',
    };
  }

  return null;
}

export function validateSelectedFile(file: File | null | undefined): FileValidationResult {
  if (!file) {
    return {
      ok: false,
      code: 'EMPTY_SELECTION',
      title: 'No file selected',
      message: 'Choose a file before trying to send.',
      nextStep: `Pick one file up to 25 MB (${APPROVED_TYPES_SUMMARY}).`,
    };
  }

  const filenameFailure = validateFilename(file.name);
  if (filenameFailure) {
    return filenameFailure;
  }

  const extension = getFileExtension(file.name);
  if (!extension || !APPROVED_FILE_EXTENSIONS.includes(extension)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILE_TYPE',
      title: 'This file type is not allowed',
      message: 'Only approved document, image, text, C/C++ source, and ZIP files can be sent.',
      nextStep: `Choose one of: ${APPROVED_TYPES_SUMMARY}.`,
    };
  }

  const normalizedMime = file.type.trim().toLowerCase();
  if (normalizedMime && BLOCKED_MIME_TYPES.includes(normalizedMime)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILE_TYPE',
      title: 'This file type is not allowed',
      message: `The browser identified this file as "${normalizedMime}", which is not accepted.`,
      nextStep: `Choose a valid file of type: ${APPROVED_TYPES_SUMMARY}.`,
    };
  }

  if (file.size <= 0) {
    return {
      ok: false,
      code: 'EMPTY_FILE',
      title: 'This file is empty',
      message: 'The selected file is 0 bytes and has no content to transfer.',
      nextStep: 'Pick a saved file that contains data and try again.',
    };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      title: 'This file is over 25 MB',
      message: 'File Drop accepts one file up to 25 MB per session.',
      nextStep: 'Compress the file or split it into smaller parts, then select it again.',
    };
  }

  return {
    ok: true,
    file: {
      name: file.name,
      sizeBytes: file.size,
      mimeType: normalizedMime || 'application/octet-stream',
      extension,
    },
  };
}

export function validateTextSnippet(
  rawText: string,
  kind: 'plain' | 'link' | 'code' = 'plain',
): TextValidationResult {
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      code: 'EMPTY_TEXT',
      title: 'Invalid characters in text',
      message: 'Text content cannot contain null bytes.',
      nextStep: 'Remove hidden binary characters and try again.',
    };
  }

  if (rawText.trim().length === 0) {
    return {
      ok: false,
      code: 'EMPTY_TEXT',
      title: 'Text is empty',
      message:
        kind === 'link'
          ? 'Paste an http:// or https:// link before sending.'
          : 'Enter text or a code snippet before sending.',
      nextStep: 'Enter content into the box or switch back to File mode.',
    };
  }

  const charCount = Array.from(rawText).length;
  if (charCount > MAX_TEXT_SNIPPET_LENGTH) {
    return {
      ok: false,
      code: 'TEXT_TOO_LONG',
      title: 'Text is too long',
      message: `Text snippets must be ${MAX_TEXT_SNIPPET_LENGTH.toLocaleString()} characters or fewer.`,
      nextStep: 'Shorten the text or send it as a .txt file instead.',
    };
  }

  if (kind === 'link') {
    const trimmed = rawText.trim();
    if (!isSafeHttpUrl(trimmed)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_URL_SCHEME',
        title: 'Only HTTP and HTTPS links are allowed',
        message: 'Links using javascript:, data:, file:, vbscript:, or other schemes are rejected.',
        nextStep: 'Paste a link starting with https:// or http://.',
      };
    }
    return { ok: true, text: trimmed };
  }

  return { ok: true, text: rawText };
}
