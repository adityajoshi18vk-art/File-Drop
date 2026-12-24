import { FileText, Image as ImageIcon, FileArchive, FileCode2, File, X } from 'lucide-react';
import type { PreviewFile } from '../../types/transfer';
import { formatBytes, getFileTypeLabel } from '../../utils/format';

function renderFileIcon(extension: string) {
  const ext = extension.toLowerCase();
  const iconProps = { className: 'h-6 w-6 text-accent', strokeWidth: 1.75 };

  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') {
    return <ImageIcon {...iconProps} />;
  }
  if (ext === 'zip') {
    return <FileArchive {...iconProps} />;
  }
  if (ext === 'c' || ext === 'cpp' || ext === 'h') {
    return <FileCode2 {...iconProps} />;
  }
  if (ext === 'pdf' || ext === 'doc' || ext === 'docx' || ext === 'txt') {
    return <FileText {...iconProps} />;
  }
  return <File {...iconProps} />;
}

export interface FileSummaryCardProps {
  file: PreviewFile;
  onRemove?: () => void;
  className?: string;
}

export function FileSummaryCard({ file, onRemove, className = '' }: FileSummaryCardProps) {
  const typeLabel = getFileTypeLabel(file.extension);

  return (
    <div
      className={`flex items-start gap-4 rounded-[10px] border border-line bg-canvas p-4 ${className}`}
    >
      <div
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface"
        aria-hidden="true"
      >
        {renderFileIcon(file.extension)}
      </div>

      <div className="min-w-0 flex-1">
        <p className="text-base font-medium leading-6 text-ink [overflow-wrap:anywhere]">
          {file.name}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-muted">
          <span className="tabular-nums">{formatBytes(file.sizeBytes)}</span>
          <span aria-hidden="true">·</span>
          <span>{typeLabel}</span>
        </p>
      </div>

      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${file.name}`}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-transparent text-ink-muted hover:border-line hover:bg-surface hover:text-ink cursor-pointer"
        >
          <X className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
