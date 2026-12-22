import { useApp } from '../store/app';
import { t } from '../i18n';

/** True for the refusal of a server whose SSH key is not the one stored at the first login. */
export const serverKeyChanged = (message: string | undefined): boolean => /Host denied|different host key/i.test(message ?? '');

/** Accepts the new SSH key of a server, after a question: a reinstall changes it, but so does an interception. */
export function TrustServerKey({ host, port, onTrusted, disabled }: { host: string; port: number; onTrusted: () => void; disabled?: boolean }) {
  const confirm = useApp((s) => s.confirm);
  const pushToast = useApp((s) => s.pushToast);
  const trust = async () => {
    const yes = await confirm({
      title: t('Trust the new key of {host}?', { host }),
      body: t('Do this only if you reinstalled the server or changed its SSH key. The app then stores the key it gets at the next login.'),
      confirmLabel: t('Trust new key'),
      tone: 'warning',
    });
    if (!yes) return;
    try {
      await window.api.ssh.forgetHostKey({ host, port });
      onTrusted();
    } catch (err) {
      pushToast({ title: t('The new key was not trusted'), body: (err as Error).message, tone: 'error' });
    }
  };
  return (
    <button type="button" className="btn btn-secondary btn-sm" style={{ whiteSpace: 'normal', height: 'auto', lineHeight: 1.2 }} onClick={() => void trust()} disabled={disabled}>
      {t('Trust new key')}
    </button>
  );
}
