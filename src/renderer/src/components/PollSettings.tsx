import { fmtCount } from '../lib/format';
import { useEffect, useState } from 'react';
import { awayPaces, callsPerDay, POLL_DEFAULTS, POLL_JOB_NAMES, POLL_JOBS, type PollJob, type PollKey } from '../../../shared/poll';
import type { AppSettings } from '../../../shared/types';
import { type Msg, msg, t } from '../i18n';
import { MIcon } from './MIcon';

// ─── Background refresh ───
// One row per job of shared/poll.ts, so the page, the scheduler and the command line always agree.

const TEXT: Record<PollJob, { title: Msg; line: Msg }> = {
  wallet: { title: msg('Wallet balance'), line: msg('How often SOL and tDVPN balances are read.') },
  nodes: { title: msg('Node status'), line: msg('How often each node\'s users, earnings and reachability are read.') },
  hidden: { title: msg('While you are away'), line: msg('Wallet and nodes are read no more often than this while the window is hidden, or after 5 minutes without mouse or keyboard.') },
  leases: { title: msg('Leases'), line: msg('How often known leases are read while a page shows them.') },
  scan: { title: msg('New leases and subscribers'), line: msg('How often Solana is searched for new ones while a page shows them.') },
  network: { title: msg('Network map'), line: msg('How often the nodes of the whole network are read while a page shows them.') },
  settle: { title: msg('Ended leases'), line: msg('How often the app looks whether an ended lease is paid out.') },
  rpc: { title: msg('Endpoint check'), line: msg('How often this page asks each endpoint whether it answers.') },
};

export function PollSettings({ draft, nodes, onChange }: { draft: AppSettings; nodes: number; onChange: (patch: Partial<AppSettings>) => void }) {
  const paces = Object.fromEntries(POLL_JOB_NAMES.map((j) => [POLL_JOBS[j].key, draft[POLL_JOBS[j].key] ?? POLL_JOBS[j].def])) as Record<PollKey, number>;
  const standard = POLL_JOB_NAMES.every((j) => paces[POLL_JOBS[j].key] === POLL_JOBS[j].def);
  const open = fmtCount(callsPerDay(paces, nodes));
  const away = fmtCount(callsPerDay(awayPaces(paces), nodes));
  return (
    <section className="card sy-card">
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="autorenew" size={16} />
          <h2 className="card-title">{t('Background refresh')}</h2>
        </div>
        <button className="btn btn-ghost btn-sm" disabled={standard} onClick={() => onChange(POLL_DEFAULTS)}>
          {t('Reset to defaults')}
        </button>
      </div>
      {POLL_JOB_NAMES.map((job) => {
        const { key, min, max } = POLL_JOBS[job];
        return (
          <IntervalRow
            key={job}
            title={t(TEXT[job].title)}
            line={t(TEXT[job].line)}
            min={min}
            max={max}
            value={paces[key]}
            onChange={(v) => onChange({ [key]: v })}
          />
        );
      })}
      <div className="sy-set settings-refresh-estimate">
        <div className="sy-caption">
          {t('This app makes about {open} calls a day to the RPC endpoint if you use it all day, and about {away} while you are away. Your nodes make their own calls on top.', { open, away })}
        </div>
      </div>
    </section>
  );
}

function IntervalRow({ title, line, min, max, value, onChange }: {
  title: string;
  line: string;
  min: number;
  max: number;
  value: number;
  onChange: (next: number) => void;
}) {
  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  // The typed text is kept as typed: limiting it on every key made "60" impossible to enter
  // (6 became the minimum first). The limits apply when the field is left.
  const [text, setText] = useState(String(Number.isFinite(value) ? value : min));
  useEffect(() => {
    setText((was) => (Number(was) === value ? was : String(value)));
  }, [value]);
  return (
    <div className="sy-set settings-interval">
      <div className="sy-set-main">
        <div className="sy-row-title">{title}</div>
        <div className="sy-caption">{t('{line} {min} to {max} seconds.', { line, min, max })}</div>
      </div>
      <div className="sy-set-ctl">
        <input
          type="number"
          min={min}
          max={max}
          step={5}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const raw = Number(e.target.value);
            if (e.target.value.trim() !== '' && Number.isFinite(raw) && raw >= min && raw <= max) onChange(Math.round(raw));
          }}
          onBlur={() => {
            const raw = Number(text);
            const next = text.trim() !== '' && Number.isFinite(raw) ? clamp(raw) : value;
            setText(String(next));
            if (next !== value) onChange(next);
          }}
          className="field-input"
          aria-label={t('{title}, seconds', { title })}
        />
        <span className="sy-caption">{t('seconds')}</span>
      </div>
    </div>
  );
}
