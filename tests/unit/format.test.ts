import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCountdown,
  getFileExtension,
  getFileTypeLabel,
  isAllowedExtension,
} from '../../src/utils/format';

describe('format helpers', () => {
  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024 * 1.4)).toBe('1.4 MB');
    expect(formatBytes(26_214_400)).toBe('25 MB');
    expect(formatBytes(-10)).toBe('0 B');
  });

  it('formats countdown timers as MM:SS', () => {
    expect(formatCountdown(600)).toBe('10:00');
    expect(formatCountdown(564)).toBe('09:24');
    expect(formatCountdown(5)).toBe('00:05');
    expect(formatCountdown(-4)).toBe('00:00');
  });

  it('extracts and validates extensions', () => {
    expect(getFileExtension('question-paper.PDF')).toBe('pdf');
    expect(getFileExtension('noext')).toBe('');
    expect(getFileExtension('.gitignore')).toBe('');
    expect(getFileTypeLabel('cpp')).toBe('C++ source file');
    expect(isAllowedExtension('cpp', ['pdf', 'cpp'])).toBe(true);
    expect(isAllowedExtension('exe', ['pdf', 'cpp'])).toBe(false);
  });
});
