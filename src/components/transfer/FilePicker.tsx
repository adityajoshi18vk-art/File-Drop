import { useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Upload } from 'lucide-react';
import type { PreviewFile } from '../../types/transfer';
import { APPROVED_FILE_EXTENSIONS, APPROVED_TYPES_SUMMARY } from '../../lib/validation';
import { SecondaryButton } from '../common/SecondaryButton';
import { FileDetails } from './FileDetails';

export interface FilePickerProps {
  selectedFile: PreviewFile | null;
  onSelectFile: (file: File | undefined) => void;
  onRemoveFile: () => void;
  disabled?: boolean;
  errorId?: string;
  hasError?: boolean;
}

export function FilePicker({
  selectedFile,
  onSelectFile,
  onRemoveFile,
  disabled = false,
  errorId,
  hasError = false,
}: FilePickerProps) {
  const inputId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    onSelectFile(file);
    // Reset input so re-selecting the same file still fires onChange.
    event.target.value = '';
  }

  function handleDragOver(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (!disabled) {
      setIsDragging(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setIsDragging(false);
    if (disabled) {
      return;
    }
    const file = event.dataTransfer.files?.[0];
    onSelectFile(file);
  }

  function triggerPicker() {
    if (!disabled) {
      inputRef.current?.click();
    }
  }

  const describedBy = [hasError ? errorId : undefined, hintId].filter(Boolean).join(' ');

  return (
    <div className="flex flex-col gap-3">
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        disabled={disabled}
        accept={APPROVED_FILE_EXTENSIONS.map((ext) => `.${ext}`).join(',')}
        onChange={handleChange}
        aria-describedby={describedBy}
        aria-invalid={hasError || undefined}
        className="sr-only"
      />

      {selectedFile ? (
        <div className="flex flex-col gap-3">
          <FileDetails file={selectedFile} onRemove={disabled ? undefined : onRemoveFile} />
          <SecondaryButton size="md" disabled={disabled} onClick={triggerPicker}>
            Choose a different file
          </SecondaryButton>
        </div>
      ) : (
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`flex min-h-[148px] flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed px-4 py-6 text-center transition-colors ${
            isDragging
              ? 'border-accent bg-accent-soft'
              : hasError
                ? 'border-error-border bg-error-soft/40'
                : 'border-line-strong bg-canvas'
          }`}
        >
          <Upload className="h-6 w-6 text-accent" strokeWidth={1.75} aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-base font-medium text-ink">Select a file from this device</p>
            <p className="text-sm text-ink-muted">
              One file, maximum 25 MB. Drag and drop supported.
            </p>
          </div>
          <SecondaryButton size="md" disabled={disabled} onClick={triggerPicker}>
            Choose file
          </SecondaryButton>
        </div>
      )}

      <p id={hintId} className="text-sm leading-5 text-ink-muted">
        Allowed types: {APPROVED_TYPES_SUMMARY}.
      </p>
    </div>
  );
}
