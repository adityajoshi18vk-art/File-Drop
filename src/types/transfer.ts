export type DeviceRole = 'receiver' | 'sender';

export type ComposeMode = 'file' | 'text';

export type WaitingConnectionState = 'waiting' | 'connected';

export type SendingVisualState = 'uploading' | 'retryable-error';

export type ErrorStateKind =
  | 'expired'
  | 'invalid-type'
  | 'too-large'
  | 'network'
  | 'upload-failed'
  | 'download-failed'
  | 'occupied'
  | 'cancelled';

export interface PreviewFile {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly extension: string;
}

export interface ErrorStateDefinition {
  readonly kind: ErrorStateKind;
  readonly code: string;
  readonly title: string;
  readonly description: string;
  readonly nextStep: string;
  readonly primaryActionLabel: string;
  readonly primaryActionTo: string;
  readonly secondaryActionLabel: string;
  readonly secondaryActionTo: string;
}
