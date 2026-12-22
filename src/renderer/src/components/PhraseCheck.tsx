import { useState } from 'react';
import { wrongPhraseWords } from '../../../shared/phrase-check';
import { t } from '../i18n';

/**
 * Some words of a recovery phrase typed back from the written copy, by position (Q0297).
 * The phrase itself is never in the DOM here. Used for a new wallet and for a saved one whose copy was never checked.
 * Hooks: data-phrase-ask="N" (input, 1-based), data-phrase-check-submit, data-phrase-wrong (error).
 */
export function PhraseCheck({ mnemonic, positions, busy = false, error = null, onRight, onShowAgain }: {
  mnemonic: string;
  /** 0-based word positions to ask for. */
  positions: number[];
  busy?: boolean;
  error?: string | null;
  onRight: () => void;
  onShowAgain: () => void;
}) {
  const [answers, setAnswers] = useState<string[]>([]);
  const [wrong, setWrong] = useState<number[]>([]);
  return (
    <div className="ws-phrase-body">
      <p className="ws-phrase-help">
        {t('Enter these words from your written copy to confirm it is correct.')}
      </p>
      <div className="ws-verify-words">
        {positions.map((p, i) => (
          <div key={p}>
            <label className="field-label" htmlFor={`pw${p}`}>{t('Word {p}', { p: p + 1 })}</label>
            <input
              id={`pw${p}`}
              data-phrase-ask={p + 1}
              aria-label={t('Word {p}', { p: p + 1 })}
              className="field-input mono-inline"
              aria-invalid={wrong.includes(p)}
              value={answers[i] ?? ''}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => {
                const next = [...answers];
                next[i] = e.target.value;
                setAnswers(next);
                setWrong([]);
              }}
            />
          </div>
        ))}
      </div>
      {wrong.length > 0 && (
        <div className="callout callout-danger text-xs" role="alert" data-phrase-wrong={wrong.map((p) => p + 1).join(',')}>
          {wrong.length === 1 ? t('Word {value} does not match. Check your copy, or show the phrase again.', { value: wrong[0] + 1 }) : t('Words {wrong} do not match. Check your copy, or show the phrase again.', { wrong: wrong.map((p) => p + 1).join(', ') })}
        </div>
      )}
      {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
      <div className="ws-phrase-footer">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onShowAgain}>
          {t('Show the phrase again')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          data-phrase-check-submit
          disabled={busy}
          onClick={() => {
            const bad = wrongPhraseWords(mnemonic, positions, answers);
            if (bad.length) setWrong(bad);
            else onRight();
          }}
        >
          {busy ? t('Working') : t('Check')}
        </button>
      </div>
    </div>
  );
}

/** The words of a phrase, numbered. Hook: data-phrase-word="N" (1-based). */
export function PhraseWords({ mnemonic }: { mnemonic: string }) {
  return (
    <ol className="ws-word-sheet">
      {mnemonic.trim().split(/\s+/).map((word, i) => (
        <li key={i} data-phrase-word={i + 1}>
          <span className="ws-word-number">{String(i + 1).padStart(2, '0')}</span>
          <bdi dir="ltr">{word}</bdi>
        </li>
      ))}
    </ol>
  );
}
