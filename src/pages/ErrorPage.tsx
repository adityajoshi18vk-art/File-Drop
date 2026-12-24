import { useSearchParams } from 'react-router-dom';
import { AppShell } from '../components/layout/AppShell';
import { ErrorView } from '../components/transfer/ErrorView';
import { ERROR_STATES, ERROR_STATE_LIST } from '../data/mockStates';
import type { ErrorStateKind } from '../types/transfer';

function isErrorStateKind(value: string | null): value is ErrorStateKind {
  return value !== null && Object.hasOwn(ERROR_STATES, value);
}

export function ErrorPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawType = searchParams.get('type');
  const activeKind: ErrorStateKind = isErrorStateKind(rawType) ? rawType : 'expired';
  const definition = ERROR_STATES[activeKind];

  return (
    <AppShell backTo="/">
      <div className="flex flex-col gap-6">
        <ErrorView definition={definition} />

        <nav
          aria-label="Preview other error states"
          className="rounded-[10px] border border-line bg-surface p-4"
        >
          <p className="mb-3 text-sm font-medium text-ink-muted">Preview all error states</p>
          <div className="flex flex-wrap gap-2">
            {ERROR_STATE_LIST.map((item) => {
              const isSelected = item.kind === activeKind;
              return (
                <button
                  key={item.kind}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSearchParams({ type: item.kind })}
                  className={`min-h-10 rounded-[10px] border px-3 text-sm font-medium transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-accent bg-accent-soft text-accent'
                      : 'border-line bg-canvas text-ink-muted hover:border-line-strong hover:text-ink'
                  }`}
                >
                  {item.kind}
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    </AppShell>
  );
}
