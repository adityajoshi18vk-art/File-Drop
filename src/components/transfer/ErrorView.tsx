import {
  AlertCircle,
  Ban,
  Clock,
  FileWarning,
  HardDriveUpload,
  Users,
  WifiOff,
  Download,
} from 'lucide-react';
import type { ErrorStateDefinition, ErrorStateKind } from '../../types/transfer';
import { Card } from '../common/Card';
import { LinkButton } from '../common/Button';
import { StatusBadge } from '../common/StatusBadge';

function renderErrorIcon(kind: ErrorStateKind) {
  const props = { className: 'h-5 w-5', strokeWidth: 1.75 };
  switch (kind) {
    case 'expired':
      return <Clock {...props} />;
    case 'invalid-type':
      return <FileWarning {...props} />;
    case 'too-large':
      return <HardDriveUpload {...props} />;
    case 'network':
      return <WifiOff {...props} />;
    case 'upload-failed':
      return <AlertCircle {...props} />;
    case 'download-failed':
      return <Download {...props} />;
    case 'occupied':
      return <Users {...props} />;
    case 'cancelled':
      return <Ban {...props} />;
  }
}

export interface ErrorViewProps {
  definition: ErrorStateDefinition;
}

export function ErrorView({ definition }: ErrorViewProps) {
  return (
    <Card padding="lg" role="alert" aria-labelledby="error-title" aria-describedby="error-desc">
      <div className="flex flex-col gap-5">
        <div>
          <StatusBadge tone="error" icon={renderErrorIcon(definition.kind)}>
            {definition.code}
          </StatusBadge>
          <h1 id="error-title" className="mt-4 text-2xl font-semibold tracking-tight text-ink">
            {definition.title}
          </h1>
          <p id="error-desc" className="mt-2 text-base leading-6 text-ink-muted">
            {definition.description}
          </p>
        </div>

        <div className="rounded-[10px] border border-line bg-canvas p-4">
          <p className="text-sm font-medium text-ink-muted">What to do next</p>
          <p className="mt-1 text-base leading-6 text-ink">{definition.nextStep}</p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row">
          <LinkButton to={definition.primaryActionTo} variant="primary" size="lg" fullWidth>
            {definition.primaryActionLabel}
          </LinkButton>
          <LinkButton to={definition.secondaryActionTo} variant="secondary" size="lg" fullWidth>
            {definition.secondaryActionLabel}
          </LinkButton>
        </div>
      </div>
    </Card>
  );
}
