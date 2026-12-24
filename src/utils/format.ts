const FILE_TYPE_LABELS: Record<string, string> = {
  pdf: 'PDF document',
  docx: 'Word document',
  pptx: 'PowerPoint presentation',
  xlsx: 'Excel spreadsheet',
  png: 'PNG image',
  jpg: 'JPEG image',
  jpeg: 'JPEG image',
  txt: 'Plain text file',
  c: 'C source file',
  cpp: 'C++ source file',
  h: 'C/C++ header file',
  zip: 'ZIP archive',
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === filename.length - 1) {
    return '';
  }
  return filename.slice(lastDot + 1).toLowerCase();
}

export function getFileTypeLabel(extension: string): string {
  const normalized = extension.replace(/^\./, '').toLowerCase();
  return FILE_TYPE_LABELS[normalized] ?? (normalized ? `${normalized.toUpperCase()} file` : 'File');
}

export function isAllowedExtension(extension: string, allowlist: readonly string[]): boolean {
  const normalized = extension.replace(/^\./, '').toLowerCase();
  return allowlist.includes(normalized);
}
