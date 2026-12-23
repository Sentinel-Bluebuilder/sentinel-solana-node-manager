import { MIcon } from './MIcon';
import { t } from '../i18n';

export interface SshSecretValue {
  mode: 'password' | 'key';
  password: string;
  privateKey: string;
  passphrase: string;
}

export const emptySecret: SshSecretValue = { mode: 'password', password: '', privateKey: '', passphrase: '' };

export const secretEntered = (s: SshSecretValue): boolean => (s.mode === 'key' ? s.privateKey.trim() !== '' : s.password !== '');

/** Only the chosen way to log in, ready to spread into a login. */
export const secretFields = (s: SshSecretValue): { password?: string; privateKey?: string; passphrase?: string } => ({
  password: s.mode === 'password' ? s.password : undefined,
  privateKey: s.mode === 'key' ? s.privateKey : undefined,
  passphrase: s.mode === 'key' && s.passphrase ? s.passphrase : undefined,
});

/** Password or private key of a server: the same fields wherever one is asked for. */
export function SshSecret({ value, onChange }: { value: SshSecretValue; onChange: (next: SshSecretValue) => void }) {
  const set = (patch: Partial<SshSecretValue>): void => onChange({ ...value, ...patch });
  return (
    <div className="ssh-secret flex flex-col gap-1.5 col-span-full" data-mode={value.mode}>
      <div className="flex gap-2" role="group" aria-label={t('Authentication method')}>
        {(['password', 'key'] as const).map((mode) => (
          <button key={mode} type="button" aria-pressed={value.mode === mode}
            className={`btn flex-1 ${value.mode === mode ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => mode !== value.mode && set({ mode })}>
            <MIcon name={mode === 'key' ? 'key' : 'password'} size={14} />
            {mode === 'key' ? t('SSH Key') : t('SSH Password')}
          </button>
        ))}
      </div>
      {value.mode === 'key' ? (
        <>
          <textarea className="field-input mono-inline text-xs" rows={2} aria-label={t('SSH private key')}
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            value={value.privateKey} onChange={(e) => set({ privateKey: e.target.value })} />
          <input className="field-input" type="password" aria-label={t('Key passphrase (optional)')}
            placeholder={t('Passphrase (optional)')} value={value.passphrase} onChange={(e) => set({ passphrase: e.target.value })} />
        </>
      ) : (
        <input className="field-input" type="password" aria-label={t('SSH Password')} placeholder={t('SSH Password')}
          value={value.password} onChange={(e) => set({ password: e.target.value })} />
      )}
    </div>
  );
}
