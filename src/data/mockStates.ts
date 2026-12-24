import type { ErrorStateDefinition, ErrorStateKind, PreviewFile } from '../types/transfer';

export const ALLOWED_EXTENSIONS: readonly string[] = [
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'png',
  'jpg',
  'txt',
  'c',
  'cpp',
  'h',
];

export const ALLOWED_TYPES_LABEL = 'PDF, DOCX, PPTX, XLSX, PNG, JPG, TXT, C, CPP, H';

export const MAX_FILE_SIZE_BYTES = 26_214_400; // 25 MiB (visual preview constant)
export const SESSION_DURATION_SECONDS = 600; // 10 minutes

// Realistic sample data used only for static UI previews.
export const PREVIEW_MATCH_NUMBER = '47';
export const PREVIEW_REMAINING_SECONDS = 564; // 09:24
export const PREVIEW_UPLOAD_PERCENT = 64;

export const PREVIEW_FILE: PreviewFile = {
  name: 'cpp-practical-04-questions.pdf',
  sizeBytes: 1_468_006, // ~1.4 MB
  mimeType: 'application/pdf',
  extension: 'pdf',
};

export const PREVIEW_TEXT_SNIPPET = `#include <iostream>
int main() {
    std::cout << "Hello, lab PC\\n";
    return 0;
}`;

export const ERROR_STATES: Record<ErrorStateKind, ErrorStateDefinition> = {
  expired: {
    kind: 'expired',
    code: 'SESSION_EXPIRED',
    title: 'This session has expired',
    description:
      'Sessions last 10 minutes to keep shared computers clean. Any uploaded file has been removed.',
    nextStep: 'Open Receive on the computer to show a new QR code, then scan it again.',
    primaryActionLabel: 'Start a new receive session',
    primaryActionTo: '/receive',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
  'invalid-type': {
    kind: 'invalid-type',
    code: 'UNSUPPORTED_FILE_TYPE',
    title: 'This file type is not allowed',
    description:
      'File Drop only accepts documents, images, plain text, C/C++ source files, and ZIP archives.',
    nextStep: `Choose one of: ${ALLOWED_TYPES_LABEL}.`,
    primaryActionLabel: 'Choose another file',
    primaryActionTo: '/send',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
  'too-large': {
    kind: 'too-large',
    code: 'FILE_TOO_LARGE',
    title: 'This file is over 25 MB',
    description: 'File Drop accepts one file up to 25 MB per session.',
    nextStep: 'Compress the file or split it into smaller parts, then select it again.',
    primaryActionLabel: 'Choose a smaller file',
    primaryActionTo: '/send',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
  network: {
    kind: 'network',
    code: 'NETWORK_ERROR',
    title: 'No connection to File Drop',
    description: 'This device could not reach the server. Your transfer has not finished.',
    nextStep: 'Check your mobile data or Wi-Fi connection and try again.',
    primaryActionLabel: 'Try again',
    primaryActionTo: '/receive',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
  'upload-failed': {
    kind: 'upload-failed',
    code: 'UPLOAD_FAILED',
    title: 'Upload did not finish',
    description:
      'The connection dropped while sending your file, so the computer did not receive it.',
    nextStep:
      'Stay on a stable connection and retry the upload while the session timer is still running.',
    primaryActionLabel: 'Retry upload',
    primaryActionTo: '/send/sending?state=uploading',
    secondaryActionLabel: 'Choose another file',
    secondaryActionTo: '/send',
  },
  'download-failed': {
    kind: 'download-failed',
    code: 'DOWNLOAD_FAILED',
    title: 'Download did not finish',
    description: 'The temporary 60-second download link expired or the transfer was interrupted.',
    nextStep: 'Request a fresh download link while the session is still open.',
    primaryActionLabel: 'Try download again',
    primaryActionTo: '/receive/received',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
  occupied: {
    kind: 'occupied',
    code: 'SESSION_ALREADY_JOINED',
    title: 'Another phone already joined',
    description: 'Only one phone can connect to a QR code at a time.',
    nextStep:
      'If that was not your phone, cancel the session on the computer and create a new QR code.',
    primaryActionLabel: 'Back to home',
    primaryActionTo: '/',
    secondaryActionLabel: 'Start receive on this device',
    secondaryActionTo: '/receive',
  },
  cancelled: {
    kind: 'cancelled',
    code: 'SESSION_CANCELLED',
    title: 'This session was cancelled',
    description: 'One of the devices cancelled the transfer, and the session is now closed.',
    nextStep: 'Start a new receive session on the computer when you are ready to try again.',
    primaryActionLabel: 'Start a new receive session',
    primaryActionTo: '/receive',
    secondaryActionLabel: 'Back to home',
    secondaryActionTo: '/',
  },
};

export const ERROR_STATE_LIST: readonly ErrorStateDefinition[] = Object.values(ERROR_STATES);
