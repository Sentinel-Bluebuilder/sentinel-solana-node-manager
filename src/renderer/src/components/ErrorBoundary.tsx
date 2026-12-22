import React from 'react';
import { t } from '../i18n';

interface Props {
  children: React.ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private reset = () => this.setState({ error: null });

  private reload = () => window.location.reload();

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        className="h-full w-full grid place-items-center p-6"
        style={{ background: 'var(--bg)' }}
      >
        <div
          className="max-w-lg w-full card"
          style={{ border: '1px solid var(--border)' }}
        >
          <div className="card-header">
            <div className="card-title" style={{ color: 'var(--red)' }}>
              {t('Something went wrong')}
            </div>
          </div>
          <div className="card-body flex flex-col gap-3">
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {t('Something went wrong in this window. Your nodes keep running.')}
            </div>
            <pre
              className="text-[11px] mono-inline p-2 overflow-auto max-h-40"
              style={{
                background: 'var(--bg-input)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text)',
              }}
            >
              {t(error.message)}
              {error.stack ? `\n\n${error.stack.split('\n').slice(0, 6).join('\n')}` : ''}
            </pre>
            <div className="flex gap-2">
              <button className="btn btn-secondary flex-1" onClick={this.reset}>
                {t('Try again')}
              </button>
              <button className="btn btn-primary flex-1" onClick={this.reload}>
                {t('Reload window')}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
