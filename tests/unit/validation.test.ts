import { describe, expect, it } from 'vitest';
import {
  MAX_FILE_SIZE_BYTES,
  MAX_TEXT_SNIPPET_LENGTH,
  validateFilename,
  validateSelectedFile,
  validateTextSnippet,
} from '../../src/lib/validation';

function makeFile(name: string, size: number, type = 'application/pdf'): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('validation utilities (UX-only checks)', () => {
  it('rejects empty selection', () => {
    const result = validateSelectedFile(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('EMPTY_SELECTION');
    }
  });

  it('rejects zero-byte files', () => {
    const result = validateSelectedFile(makeFile('notes.txt', 0, 'text/plain'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('EMPTY_FILE');
    }
  });

  it('accepts a file of exactly 25 MiB and rejects 1 byte over', () => {
    const exact = validateSelectedFile(makeFile('exact.pdf', MAX_FILE_SIZE_BYTES));
    expect(exact.ok).toBe(true);

    const over = validateSelectedFile(makeFile('too-big.pdf', MAX_FILE_SIZE_BYTES + 1));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.code).toBe('FILE_TOO_LARGE');
    }
  });

  it('accepts approved extensions including spaces and Unicode filenames', () => {
    const result = validateSelectedFile(makeFile('C++ Practical प्रश्न 04.cpp', 1024, 'text/plain'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.file.extension).toBe('cpp');
      expect(result.file.name).toBe('C++ Practical प्रश्न 04.cpp');
    }
  });

  it('rejects disallowed extensions and double-extension tricks', () => {
    expect(validateSelectedFile(makeFile('run.exe', 100, 'application/octet-stream')).ok).toBe(
      false,
    );
    expect(validateSelectedFile(makeFile('notes.pdf.exe', 100, 'application/pdf')).ok).toBe(false);
    expect(validateSelectedFile(makeFile('noextension', 100, 'text/plain')).ok).toBe(false);
  });

  it('rejects blocked executable or HTML MIME types even with an allowed extension', () => {
    const result = validateSelectedFile(makeFile('fake.txt', 100, 'text/html'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('UNSUPPORTED_FILE_TYPE');
    }
  });

  it('rejects invalid filenames', () => {
    expect(validateFilename('')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('folder/file.pdf')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('..\\secret.pdf')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('file.pdf.')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('CON.pdf')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('bad\u0000name.pdf')?.code).toBe('INVALID_FILENAME');
    expect(validateFilename(`${'a'.repeat(256)}.pdf`)?.code).toBe('INVALID_FILENAME');
    expect(validateFilename('valid-name_01.pdf')).toBeNull();
  });

  it('validates text snippets', () => {
    expect(validateTextSnippet('   ').ok).toBe(false);
    expect(validateTextSnippet('a'.repeat(MAX_TEXT_SNIPPET_LENGTH + 1)).ok).toBe(false);
    expect(validateTextSnippet('std::cout << 1;').ok).toBe(true);
  });
});
