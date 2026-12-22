import './cli.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import { GROUP_LABEL, type CliCommand } from '../lib/cli';
import { t } from '../i18n';

const WINDOWS = window.api?.platform === 'win32';

export function CLI() {
  const {
    navigate,
    pushToast,
    cliOutput: output,
    cliHistory: history,
    cliServerState: serverState,
    appendCliOutput,
    clearCliOutput,
    pushCliHistory,
    setCliServerState,
  } = useApp();
  const [filter, setFilter] = useState('');
  const [input, setInput] = useState('');
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [running, setRunning] = useState(false);
  const [serverBusy, setServerBusy] = useState(false);
  const [hidePollSpam, setHidePollSpam] = useState(true);
  // The registry lives in main; fetch its metadata once.
  // The list is the same every time: the last one shows at once after a reload (screen audit 2026-12-16).
  const [COMMANDS, setCommands] = useKeptState<CliCommand[]>('cli:commands', []);
  // Until the list arrives the panel says it is loading; "No commands match" showed first (screen audit 2026-12-16).
  const [commandsState, setCommandsState] = useState<'loading' | 'ready' | 'failed'>(() => (COMMANDS.length ? 'ready' : 'loading'));
  useEffect(() => {
    void window.api.cli
      .commands()
      .then((c) => {
        if (!Array.isArray(c)) {
          setCommandsState('failed');
          return;
        }
        setCommands(c as CliCommand[]);
        setCommandsState('ready');
      })
      .catch((err: unknown) => {
        setCommandsState('failed');
        pushToast({ title: t('Could not load CLI commands'), body: (err as Error).message, tone: 'error' });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const outRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Preload may be missing in dev after HMR on preload-side edits. Surface a
  // synthetic state so the screen renders something useful instead of crashing.
  useEffect(() => {
    if (!window.api?.cli && !serverState) {
      setCliServerState({
        status: 'off',
        endpoint: null,
        sessionStartedAt: null,
        discoveryPath: null,
        error: t('Preload bridge missing window.api.cli — reload the app window.'),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const status = serverState?.status ?? 'off';
  const promptEnabled = status === 'off' || status === 'app-active';
  const isRemoteHolder = status === 'shell-active' || status === 'agent-active';

  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? COMMANDS.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.summary.toLowerCase().includes(q) ||
            c.group.includes(q),
        )
      : COMMANDS;
    const out = new Map<CliCommand['group'], CliCommand[]>();
    for (const c of filtered) {
      const arr = out.get(c.group) ?? [];
      arr.push(c);
      out.set(c.group, arr);
    }
    return out;
  }, [filter, COMMANDS]);

  const visibleOutput = useMemo(
    () => (hidePollSpam ? output.filter((e) => !e.poll) : output),
    [output, hidePollSpam],
  );
  const showWelcome = !visibleOutput.length || (visibleOutput.length === 1 && visibleOutput[0].id === 0);
  const hiddenPollCount = output.length - visibleOutput.length;

  useEffect(() => {
    if (outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight;
  }, [visibleOutput.length]);

  const startServer = async () => {
    setServerBusy(true);
    try {
      const s = await window.api.cli.start();
      setCliServerState(s);
      if (s.error) {
        pushToast({ title: t('CLI server failed to start'), body: s.error, tone: 'error' });
      } else {
        pushToast({ title: t('CLI server started'), tone: 'success' });
      }
    } catch (err) {
      pushToast({
        title: t('CLI server failed to start'),
        body: (err as Error).message,
        tone: 'error',
      });
    } finally {
      setServerBusy(false);
    }
  };

  const stopServer = async () => {
    setServerBusy(true);
    try {
      const s = await window.api.cli.stop();
      setCliServerState(s);
      pushToast({ title: t('CLI server stopped'), tone: 'info' });
    } finally {
      setServerBusy(false);
    }
  };

  const openInPowerShell = async () => {
    if (status === 'off') {
      pushToast({
        title: t('Start the CLI server first'),
        body: WINDOWS ? t('PowerShell connects to the same server the in-app CLI uses.') : undefined,
        tone: 'warn',
      });
      return;
    }
    setServerBusy(true);
    try {
      const r = await window.api.cli.openPowerShell();
      if (!r.ok) {
        pushToast({
          title: WINDOWS ? t('Could not open PowerShell') : t('Could not copy the terminal command'),
          body: r.error,
          tone: 'error',
        });
      } else if (r.command) {
        await navigator.clipboard.writeText(r.command);
        pushToast({ title: t('Copied. Paste it into your terminal.'), body: r.command, tone: 'success' });
      }
    } catch (err) {
      pushToast({ title: t('Could not copy'), body: (err as Error).message, tone: 'error' });
    } finally {
      setServerBusy(false);
    }
  };

  // ─── command execution ─────────────────────────────────────────────────────

  const runLocally = async (line: string, trimmed: string) => {
    // Path used when the CLI server is off — keeps the screen functional
    // even before the user starts the server.
    setRunning(true);
    const walletEpoch = useApp.getState().walletEpoch;
    try {
      const r = await window.api.cli.exec(trimmed);
      if (useApp.getState().walletEpoch !== walletEpoch) return;
      appendCliOutput(r.ok ? { kind: 'ok', text: r.text } : { kind: 'err', text: r.error ?? t('Unknown error') });
    } catch (err) {
      if (useApp.getState().walletEpoch !== walletEpoch) return;
      appendCliOutput({ kind: 'err', text: (err as Error).message });
    } finally {
      setRunning(false);
    }
    void line;
  };

  const runViaServer = async (line: string) => {
    setRunning(true);
    try {
      // Output is streamed via cli.onStream — we don't need to append here
      // for input/ok/err; the stream event arrives for both this client and
      // any other watcher.
      // The server broadcasts input/ok/err events for this run; nothing to append here.
      await window.api.cli.run(line);
    } catch (err) {
      appendCliOutput({ kind: 'err', text: (err as Error).message });
    } finally {
      setRunning(false);
    }
  };

  const run = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed === 'wallet.create') {
      navigate({ name: 'wallet-setup' });
      return;
    }
    pushCliHistory(trimmed);
    setHistoryIdx(-1);

    if (trimmed === 'clear' || trimmed === 'cls') {
      clearCliOutput();
      return;
    }
    if (trimmed === 'help') {
      appendCliOutput({ kind: 'input', text: `$ ${trimmed}` });
      const lines = [
        t('Available commands:'),
        ...COMMANDS.map((c) => `  ${c.name.padEnd(28)} ${c.summary}`),
        '',
        t('Built-in:'),
        `  ${'help'.padEnd(28)} ${t('Print this help.')}`,
        `  ${'clear, cls'.padEnd(28)} ${t('Clear the output.')}`,
        '',
        t('Tip: click any command on the left to insert its usage; ↑/↓ recalls history.'),
      ].join('\n');
      appendCliOutput({ kind: 'info', text: lines });
      return;
    }

    if (status === 'app-active') {
      // The server will broadcast input/ok/err events back to us — no local append.
      await runViaServer(trimmed);
      return;
    }

    // Server off → run in renderer (legacy fallback path).
    appendCliOutput({ kind: 'input', text: `$ ${trimmed}` });
    await runLocally(line, trimmed);
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (running || !promptEnabled) return;
    void run(input);
    setInput('');
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (history.length === 0) return;
      const next = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(next);
      setInput(history[next]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx === -1) return;
      const next = historyIdx + 1;
      if (next >= history.length) {
        setHistoryIdx(-1);
        setInput('');
      } else {
        setHistoryIdx(next);
        setInput(history[next]);
      }
    }
  };

  const insertCommand = (c: CliCommand) => {
    setInput(c.usage);
    inputRef.current?.focus();
  };

  const copyCommand = async (c: CliCommand) => {
    try {
      await navigator.clipboard.writeText(c.usage);
      pushToast({ title: t('Copied to clipboard'), body: c.name, tone: 'success' });
    } catch (e) {
      console.warn('[cli] copy failed', e);
      pushToast({ title: t('Could not copy'), body: t('Select the text to copy it manually.'), tone: 'error' });
    }
  };

  const copyEndpoint = async () => {
    const endpoint = serverState?.endpoint;
    if (!endpoint) return;
    try {
      await navigator.clipboard.writeText(endpoint);
      pushToast({ title: t('Address copied'), tone: 'success' });
    } catch (err) {
      console.warn('[cli] clipboard unavailable', (err as Error).message);
      pushToast({ title: t('Could not copy'), tone: 'error' });
    }
  };

  const runCommand = (c: CliCommand) => {
    if (running || !promptEnabled) return;
    void run(c.name);
  };

  // ─── server status display ────────────────────────────────────────────────

  const statusLabel =
    status === 'off'
      ? t('Server off')
      : status === 'app-active'
        ? t('Active in app')
        : status === 'shell-active'
          ? WINDOWS
            ? t('Active in PowerShell — read-only here')
            : t('Active in a terminal — read-only here')
          : t('Active in AI agent — read-only here');

  const statusTone =
    status === 'off'
      ? { color: 'var(--text-dim)', dot: 'var(--text-dim)' }
      : status === 'app-active'
        ? { color: 'var(--green)', dot: 'var(--green)' }
        : { color: 'var(--yellow)', dot: 'var(--yellow)' };

  return (
    <div className="flex flex-col gap-3" style={{ height: 'calc(100vh - 96px)' }}>
      <PageHeader
        title={t('CLI')}
        subtitle={t('Every IPC handler the GUI uses, callable from here, PowerShell, or an AI agent.')}
      />

      {/* Server control bar */}
      <div className="card grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-4 shrink-0" style={{ padding: '14px 16px' }}>
        <div
          className="grid place-items-center shrink-0"
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'var(--bg-input)',
            border: '1px solid var(--border)',
            color: status === 'off' ? 'var(--text-dim)' : 'var(--accent)',
          }}
        >
          {/* Command prompt: a chevron and a cursor line. */}
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M5 7.5 10 12l-5 4.5"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M12.5 17H19" stroke="var(--text)" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </div>
        <div className="grid grid-rows-[20px_24px] items-center min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[14px] font-medium shrink-0" style={{ color: 'var(--text)' }}>
              {t('CLI server')}
            </span>
            <span
              className={`chip min-w-0 ${status === 'off' ? 'chip-muted' : status === 'app-active' ? 'chip-success' : 'chip-warn'}`}
              title={statusLabel}
            >
              <span className="row-text">{statusLabel}</span>
            </span>
          </div>
          {serverState?.endpoint ? (
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[12px] shrink-0" style={{ color: 'var(--text-dim)' }}>
                {t('Listening on')}
              </span>
              <button
                type="button"
                onClick={() => void copyEndpoint()}
                title={t('Copy the address')}
                className="flex items-center gap-2 min-w-0 h-6"
                style={{
                  padding: '0 8px',
                  borderRadius: 6,
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                  cursor: 'pointer',
                }}
              >
                <span className="text-[12px] row-text" dir="ltr" style={{ fontFamily: 'var(--font-mono)' }}>
                  {serverState.endpoint}
                </span>
                <MIcon className="shrink-0" name="content_copy" size={12} />
              </button>
            </div>
          ) : (
            <div className="text-[12px] row-text" style={{ color: 'var(--text-dim)' }} title={t('Start the server so PowerShell or an AI agent can share this session.')}>
              {t('Start the server so PowerShell or an AI agent can share this session.')}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {status === 'off' ? (
            <button className="btn btn-tint" onClick={() => void startServer()} disabled={serverBusy}>
              <MIcon name="play_arrow" size={14} />
              {t('Start server')}
            </button>
          ) : (
            <>
              <button
                className="btn btn-secondary"
                onClick={() => void openInPowerShell()}
                disabled={serverBusy}
                title={WINDOWS ? t('Open a PowerShell window connected to this server') : t('Copy the command that connects your terminal to this server')}
              >
                <MIcon name="terminal" size={14} />
                {WINDOWS ? t('Open in PowerShell') : t('Copy terminal command')}
              </button>
              <button
                className="btn btn-danger"
                style={{ color: 'color-mix(in srgb, var(--red) 80%, var(--text))' }}
                onClick={() => void stopServer()}
                disabled={serverBusy}
              >
                <MIcon name="stop" size={16} filled />
                {t('Stop server')}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="cli-panels grid grid-cols-12 gap-4 flex-1 min-h-0">
        {/* Reference panel */}
        <div className="col-span-12 lg:col-span-5 flex flex-col min-h-0">
          <div className="card flex flex-col overflow-hidden flex-1 min-h-0">
            <div className="card-header">
              <div className="card-title flex items-center gap-2">
                <MIcon name="menu_book" size={14} />
                {t('Command reference')}
              </div>
              <div className="cli-command-filter">
                <MIcon name="search" size={12} />
                <input
                  type="text"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  aria-label={t('Filter')}
                  placeholder={t('Filter')}
                  className="flex-1 min-w-0 bg-transparent text-xs outline-none"
                  style={{ color: 'var(--text)' }}
                />
              </div>
            </div>
            <div className="list-scroll overflow-y-auto overflow-x-hidden flex-1 min-h-0">
              {[...groups.entries()].map(([group, cmds]) => (
                <div key={group}>
                  <h3 className="list-sticky-header cli-group-heading">{GROUP_LABEL[group] ?? group}</h3>
                  <ul>
                    {cmds.map((c) => (
                      <li key={c.name} className="cli-command-entry">
                        <div className="cli-command-heading">
                          <code dir="ltr">{c.name}</code>
                          <div className="cli-command-tools">
                            <button
                              className="cli-command-tool"
                              title={t('Insert into prompt')}
                              onClick={() => insertCommand(c)}
                              disabled={!promptEnabled}
                            >
                              <MIcon name="input" size={15} />
                            </button>
                            <button
                              className="cli-command-tool"
                              title={t('Copy usage line')}
                              onClick={() => void copyCommand(c)}
                            >
                              <MIcon name="content_copy" size={14} />
                            </button>
                            {c.args.length === 0 && (
                              <button
                                className="cli-command-tool"
                                title={t('Run now')}
                                onClick={() => runCommand(c)}
                                disabled={running || !promptEnabled}
                              >
                                <MIcon name="play_arrow" size={16} />
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="cli-command-summary">{t(c.summary)}</p>
                        {c.usage.trim() !== c.name && <pre className="cli-command-usage" dir="ltr"><code>{c.usage}</code></pre>}
                        {c.args.length > 0 && (
                          <ul className="flex flex-col gap-0.5 ps-1">
                            {c.args.map((a) => (
                              <li
                                key={a.name}
                                className="text-[11px] flex items-start gap-2"
                                style={{ color: 'var(--text-dim)' }}
                              >
                                <code
                                  className="shrink-0"
                                  style={{
                                    color: a.required
                                      ? 'var(--text)'
                                      : 'var(--text-muted)',
                                    fontFamily: 'var(--font-mono)',
                                  }}
                                >
                                  {a.kind === 'positional'
                                    ? `<${a.name}>`
                                    : `--${a.name}`}
                                </code>
                                <span className="min-w-0" style={{ overflowWrap: 'anywhere' }}>
                                  {a.required ? '' : '(optional) '}
                                  {a.describe}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {groups.size === 0 && (
                <div
                  className={`text-xs text-center py-8${commandsState === 'loading' ? ' loading-region' : ''}`}
                  style={{ color: 'var(--text-dim)' }}
                  {...(commandsState === 'loading' ? { role: 'status', 'aria-busy': true } : {})}
                >
                  {commandsState === 'loading'
                    ? t('Loading commands')
                    : commandsState === 'failed'
                      ? t('Could not load CLI commands')
                      : t('No commands match "{filter}".', { filter })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Terminal panel */}
        <div className="col-span-12 lg:col-span-7 flex flex-col min-h-0">
          <div className="card flex flex-col overflow-hidden flex-1 min-h-0">
            <div className="card-header cli-terminal-header">
              <div className="cli-terminal-heading">
                <h2 className="card-title"><MIcon name="terminal" size={16} />{t('Terminal')}</h2>
                <span className="cli-terminal-state" role="status" data-busy={running || isRemoteHolder || undefined}>
                  {isRemoteHolder ? t('READ-ONLY') : running ? t('Running') : t('Ready')}
                </span>
              </div>
              <div className="cli-terminal-controls" role="group" aria-label={t('Terminal')}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  title={
                    hidePollSpam
                      ? t('Show every command, including repeated polling reads.')
                      : t('Hide repeated polling reads (deploy.status, system.report, nodes.list, etc.) plus shell connect/disconnect chatter.')
                  }
                  onClick={() => setHidePollSpam((v) => !v)}
                  aria-pressed={hidePollSpam}
                >
                  <MIcon
                    name={hidePollSpam ? 'visibility_off' : 'visibility'}
                    size={15}
                  />
                  {hidePollSpam ? t('Polls hidden') : t('Hide polls')}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  title={t('Clear output')}
                  onClick={() => clearCliOutput()}
                >
                  <MIcon name="delete_sweep" size={15} />
                  {t('Clear')}
                </button>
              </div>
            </div>
            <div ref={outRef} className="cli-terminal-output">
              {showWelcome && (
                <div className="cli-terminal-welcome">
                  <h2><img src="./brand/sentinel-shield.svg" alt="" width="30" height="32" />Sentinel CLI</h2>
                  <div className="cli-terminal-shortcuts">
                    <button type="button" className="btn cli-reference-button" disabled={running || !promptEnabled} onClick={() => { void run('help'); inputRef.current?.focus(); }}>
                      <span>{t('Command reference')}</span><code dir="ltr"><span aria-hidden="true">$ </span>help</code>
                    </button>
                    <span className="cli-history-hint">{t('History')}<kbd>↑</kbd><kbd>↓</kbd></span>
                  </div>
                </div>
              )}
              {visibleOutput.map((e) => e.id !== 0 && (
                <pre key={e.id} className="cli-terminal-line" data-kind={e.kind}>
                  {e.source && e.source !== 'app' && e.source !== 'system' ? `[${e.source}] ${e.text}` : e.text}
                </pre>
              ))}
              {hidePollSpam && hiddenPollCount > 0 && (
                <div
                  className="text-[11px] mt-2 italic"
                  style={{ color: 'var(--text-dim)' }}
                >
                  {hiddenPollCount === 1 ? t('{hiddenPollCount} poll line hidden (click "Polls hidden" above to show them).', { hiddenPollCount }) : t('{hiddenPollCount} poll lines hidden (click "Polls hidden" above to show them).', { hiddenPollCount })}
                </div>
              )}
            </div>
            <form
              onSubmit={onSubmit}
              className="cli-console-prompt"
            >
              <span
                style={{
                  color: 'var(--accent)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 13,
                }}
              >
                $
              </span>
              <input
                ref={inputRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKeyDown}
                disabled={running || !promptEnabled}
                placeholder={
                  isRemoteHolder
                    ? (status === 'shell-active' ? (WINDOWS ? t('Locked — PowerShell is the active client') : t('Locked — a terminal is the active client')) : t('Locked — AI agent is the active client'))
                    : running
                      ? t('Running')
                      : t('Type a command, e.g. nodes.list')
                }
                className="flex-1 min-w-0 bg-transparent outline-none"
                style={{
                  color: 'var(--text)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 13,
                }}
                autoFocus
                spellCheck={false}
                autoComplete="off"
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={running || !promptEnabled || !input.trim()}
              >
                <MIcon name="keyboard_return" size={15} />
                {t('Run')}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
