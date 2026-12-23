import { pricesError, type PricingUnit } from '../lib/price';
import { useEffect, useState } from 'react';
import { DeploymentSidebar } from '../components/DeploymentSidebar';
import { NodeKeyChoice, nodeKeyField, type NodeKeyKind } from '../components/NodeKeyChoice';
import { PageHeader } from '../components/PageHeader';
import { HnsDeploySwitch } from '../components/HnsResolverControl';
import { MIcon } from '../components/MIcon';
import { TrustServerKey, serverKeyChanged } from '../components/TrustServerKey';
import { emptySecret, secretEntered, secretFields, SshSecret } from '../components/SshSecret';
import { useApp } from '../store/app';
import { ALL_PROTOCOLS, CheckRow, DeploymentCapacity, DeploymentPricing, DeploymentProtocolPicker, deployProtocols, nodePortCount, useCompactDeployLayout, useMultiProtocol } from '../components/DeploymentForm';
import type {
  SSHCredentials,
  SSHTestResult,
  VpnServiceType,
} from '../../../shared/types';
import { rich, t } from '../i18n';
import { singleServerPort } from '../lib/batch-pool';

export function DeploySsh() {
  const compact = useCompactDeployLayout();
  const { navigate, pushToast, wallet, nodes } = useApp();
  const [form, setForm] = useState<SSHCredentials>({
    host: '',
    port: 22,
    username: 'root',
  });
  const [secret, setSecret] = useState(emptySecret);

  const [nodeKey, setNodeKey] = useState<NodeKeyKind>('separate');
  const [moniker, setMoniker] = useState(
    `dvpn-${Math.random().toString(36).slice(2, 6)}`,
  );
  const [service, setService] = useState<VpnServiceType>('wireguard');
  // Every protocol on by default, WireGuard the main one (owner 12-21).
  const [services, setServices] = useState<VpnServiceType[]>(ALL_PROTOCOLS);
  const multiProtocol = useMultiProtocol();
  const portCount = nodePortCount(multiProtocol ? services : [service]);
  // First port of the node's 5-port block (api + service listeners).
  const [nodePort, setNodePort] = useState(41000);
  // Until the user types a port, it follows the server: the first block free of the nodes already there (D2).
  const [portTyped, setPortTyped] = useState(false);
  const ports = singleServerPort(nodes, form.host, portCount, nodePort);
  useEffect(() => {
    if (!portTyped) setNodePort(ports.suggested);
  }, [portTyped, ports.suggested]);
  const [pricingUnit, setPricingUnit] = useState<PricingUnit>('tDVPN');
  const [gigabytePrice, setGigabytePrice] = useState('0.002');
  const [hourlyPrice, setHourlyPrice] = useState('0.001');
  const [leasePrice, setLeasePrice] = useState('0.001');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [handshakeDns, setHandshakeDns] = useState(false);
  // Ticked by default, as in Reconnect: without it the server loses its login at every app restart.
  const [rememberLogin, setRememberLogin] = useState(true);

  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SSHTestResult | null>(null);
  const [deploying, setDeploying] = useState(false);
  // What was tested is this server, this login and these ports; any other makes it void.
  useEffect(() => setResult(null), [form, secret, nodePort, portCount, remoteUrl]);

  // The node uses a block of consecutive ports starting here: 5 for one protocol, more for several.
  const nodePortValid =
    Number.isInteger(nodePort) && nodePort >= 1024 && nodePort + portCount - 1 <= 65535;
  const nodePortError = !Number.isInteger(nodePort)
    ? t('Port must be a whole number.')
    : !nodePortValid
      ? t('Port must be between 1024 and {value} (the node uses {portCount} consecutive ports).', { value: 65536 - portCount, portCount })
      : ports.clash
        ? `${t('Ports overlap another node')} (${ports.clash.port}–${ports.clash.port + ports.clash.size - 1})`
        : null;

  const priceError = pricesError([gigabytePrice, hourlyPrice, Number(leasePrice) === 0 ? hourlyPrice : leasePrice], pricingUnit);
  const pricesValid = !priceError;
  // The price warning only appears once the user has pressed Deploy with a zero price.
  const [priceWarned, setPriceWarned] = useState(false);

  // The port is kept as typed: turning an emptied field into 22 at once made "2222" come out as 222222.
  const [portText, setPortText] = useState('22');
  const sshPortValid = /^\d{1,5}$/.test(portText.trim()) && Number(portText) >= 1 && Number(portText) <= 65535;
  const creds = (): SSHCredentials => ({
    ...form,
    // Trimmed: this text is compared with other nodes' servers, and is what Test connection used.
    host: form.host.trim(),
    port: Number(portText),
    ...secretFields(secret),
  });

  const publicHost = remoteUrl.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');

  /** Probe the server: the login, and whether users get to the node's ports there. */
  const runTest = async (includeCapacity = false): Promise<SSHTestResult> => {
    setResult(null);
    setTesting(true);
    try {
      const r = await window.api.ssh.test(creds(), includeCapacity, nodePortValid ? { address: publicHost, first: nodePort, count: portCount } : undefined);
      setResult(r);
      if (r.ok && r.reach && !r.reach.ok) pushToast({ title: t('Users cannot reach this server'), body: r.reach.message && t(r.reach.message), tone: 'warn' });
      else if (r.ok)
        pushToast({
          title: t('SSH works'),
            body: r.capacity ? t('Connection verified. Host capacity is in the Network tab.') : t('{latencyMs}ms ({osInfo})', { latencyMs: r.latencyMs, osInfo: r.osInfo }),
          tone: 'success',
        });
      else pushToast({ title: t('SSH failed'), body: t(r.message), tone: 'error' });
      return r;
    } catch (e) {
      const failed = { ok: false, message: (e as Error).message };
      setResult(failed);
      return failed;
    } finally {
      setTesting(false);
    }
  };

  const startDeploy = async (anyway = false) => {
    if (!wallet?.address) {
      navigate({ name: 'wallet-setup' });
      return;
    }
    if (!pricesValid) {
      setPriceWarned(true);
      return;
    }
    setPriceWarned(false);
    // Deploy tests the connection itself when it has not been tested yet, so the user needs
    // no separate Test click; a failed probe stops here and shows why.
    const tested = result?.ok ? result : await runTest();
    if (!tested.ok || (tested.reach && !tested.reach.ok && !anyway)) return;
    setDeploying(true);
    try {
      const { jobId } = await window.api.deploy.start({
        target: 'remote',
        walletAddress: wallet.address,
        ...nodeKeyField(nodeKey),
        moniker: moniker.trim(),
        ...deployProtocols(multiProtocol, service, services),
        port: nodePort,
        gigabytePriceDVPN: Number(gigabytePrice) || 0,
        hourlyPriceDVPN: Number(hourlyPrice) || 0,
        leaseHourlyPriceDVPN: Number(leasePrice) || Number(hourlyPrice) || 0,
        remoteUrl: publicHost || undefined,
        skipPortCheck: anyway,
        ssh: creds(),
        handshakeDns,
        rememberLogin,
      });
      navigate({ name: 'progress', jobId, moniker: moniker.trim(), origin: 'ssh' });
    } catch (e) {
      pushToast({
        title: t('Could not start deploy'),
        body: (e as Error).message,
        tone: 'error',
      });
    } finally {
      setDeploying(false);
    }
  };

  const credentialEntered = secretEntered(secret);
  const reach = result?.ok ? result.reach : undefined;
  const blocked = !!reach && !reach.ok;
  const loginComplete = Boolean(form.host.trim() && form.username.trim() && credentialEntered) && sshPortValid;
  const ready = loginComplete && moniker.trim().length >= 3 && nodePortValid && !ports.clash;
  const busy = testing || deploying;
  const status = !loginComplete ? t('Enter the server login')
    : !ready ? t('Review the node settings')
    : priceError ? priceError
    : testing ? t('Testing SSH and the ports') : deploying ? t('Starting deployment')
    : blocked ? t(reach.message ?? 'Users cannot reach this server')
    : result?.ok ? [t('Connected'), result.osInfo, result.latencyMs !== undefined ? `${result.latencyMs} ms` : ''].filter(Boolean).join(', ')
    : result ? (result.message ? t(result.message) : t('Connection failed')) : t('Connection tested on deploy');

  return (
    <div className="dl-workspace dl-ssh-workspace">
      <PageHeader title={t('Deploy via SSH')} right={
        <>
          <HnsDeploySwitch checked={handshakeDns} onChange={setHandshakeDns} />
          <div className="dl-ssh-modes" aria-label={t('Deployment mode')}>
            <button type="button" className="btn btn-sm btn-primary" aria-current="page"><MIcon name="dns" size={14} />{' '}{t('Single host')}</button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => navigate({ name: 'deploy-ssh-batch' })}><MIcon name="grid_view" size={14} />{' '}{t('Batch')}</button>
          </div>
        </>
      } />
      <div className="dl-work-columns">
        <section className="card dl-card dl-work-form dl-ssh-form">
          <div className="dl-body">
            <fieldset className="dl-ssh-controls" aria-label={t('SSH deployment')} disabled={busy}>
              <DeploymentProtocolPicker compact={compact} value={service} onChange={setService} {...(multiProtocol ? { values: services, onChangeValues: setServices } : {})} />
              <hr className="dl-form-divider" />
              <fieldset className="dl-connection-fields" aria-label={t('SSH connection')}>
                <div className="dl-ssh-fields">
                  <label><span className="field-label">{t('Target host')}</span>
                    <input className="field-input mono-inline" value={form.host} placeholder={t('IP address or hostname')}
                      onChange={(e) => { setForm({ ...form, host: e.target.value }); }} />
                  </label>
                  <label><span className="field-label">{t('SSH port')}</span>
                    <input className="field-input" type="number" min={1} max={65535} value={portText} aria-invalid={!sshPortValid}
                      onChange={(e) => { setPortText(e.target.value); if (/^\d{1,5}$/.test(e.target.value)) setForm({ ...form, port: Number(e.target.value) }); }} />
                  </label>
                  <label><span className="field-label">{t('Username')}</span>
                    <input className="field-input mono-inline" value={form.username} placeholder="root"
                      onChange={(e) => { setForm({ ...form, username: e.target.value }); }} />
                  </label>
                </div>
                <SshSecret value={secret} onChange={setSecret} />
                <label className="flex items-start gap-2 text-[13px]" style={{ color: 'var(--text)', lineHeight: 1.4 }}>
                  <input type="checkbox" checked={rememberLogin} onChange={(e) => setRememberLogin(e.target.checked)} className="mt-0.5" />
                  <span>{t('Remember login on this computer')}</span>
                </label>
              </fieldset>
              <hr className="dl-form-divider" />
              <div className="dl-fields">
                <h3 className="dl-ssh-node-title col-span-full">{t('Node settings')}</h3>
                <label><span className="field-label">{t('Node name')}</span>
                  <input className="field-input mono-inline" value={moniker} onChange={(e) => setMoniker(e.target.value)} aria-invalid={moniker.trim().length < 3} />
                </label>
                <label><span className="field-label">{t('First port')}{' '}{nodePortValid && <span className="dl-hint">({nodePort}–{nodePort + portCount - 1})</span>}</span>
                  <input className="field-input" type="number" value={nodePort || ''} onChange={(e) => { setPortTyped(true); setNodePort(Number(e.target.value)); }} aria-invalid={!nodePortValid || !!ports.clash} />
                </label>
                {moniker.trim().length < 3 && <p className="col-span-full dl-field-error">{t('Use at least three characters for the node name.')}</p>}
                {nodePortError && <p className="col-span-full dl-field-error">{nodePortError}</p>}
              </div>
              <hr className="dl-form-divider" />
              <div className="dl-pricing-group">
                <DeploymentPricing unit={pricingUnit} onUnitChange={setPricingUnit} rates={[
                  { label: t('Per GB'), value: gigabytePrice, onChange: setGigabytePrice },
                  { label: t('Per hour'), value: hourlyPrice, onChange: setHourlyPrice },
                  { label: t('Lease per hour'), value: leasePrice, onChange: setLeasePrice, fallback: hourlyPrice },
                ]} />
                {priceWarned && !pricesValid && <p className="dl-field-error" role="alert">{priceError}</p>}
              </div>

              <hr className="dl-form-divider" />
              <NodeKeyChoice value={nodeKey} onChange={setNodeKey} disabled={busy} />

              <hr className="dl-form-divider" />
              <details className="dl-more" open={!compact}>
                <summary><MIcon name="tune" size={18} />{t('More settings')}<MIcon name="expand_more" size={18} className="dl-chevron" /></summary>
                <div className="dl-more-body">
                  <label><span className="field-label">{rich('Public host or IP <0>(optional)</0>', undefined, [<span className="dl-hint" />])}</span>
                    <input className="field-input" value={remoteUrl} onChange={(e) => setRemoteUrl(e.target.value)}
                      placeholder={form.host.trim() || t('Defaults to the SSH host')} />
                  </label>
                </div>
              </details>
            </fieldset>
          </div>
          <footer className="dl-launch">
            <div className="dl-runtime" role="status"><span className={`dl-runtime-dot${result?.ok && !blocked && ready && !priceError ? ' ready' : blocked || (result && !result.ok) ? ' offline' : ''}`} />{status}</div>
            <div className="flex items-center gap-2 ms-auto">
              {!testing && serverKeyChanged(result?.message) && (
                <TrustServerKey host={form.host.trim()} port={Number(portText)} onTrusted={() => void runTest(true)} disabled={busy} />
              )}
              <button type="button" className="btn btn-secondary" onClick={() => void runTest(true)} disabled={!loginComplete || busy}>{testing ? t('Testing') : blocked ? t('Check again') : t('Test connection')}</button>
              {blocked && !reach.busy.length && !!wallet?.address && (
                <button type="button" className="btn btn-ghost" onClick={() => void startDeploy(true)} disabled={busy || !ready} title={t('Users cannot reach the node until the ports are open.')}>{t('Deploy anyway')}</button>
              )}
              <button type="button" className="btn btn-primary dl-submit" onClick={() => void startDeploy()} disabled={busy || blocked || (!!wallet?.address && !ready)}>
                {deploying ? t('Starting') : wallet?.address ? t('Deploy node') : t('Create or restore a wallet')}<MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </footer>
        </section>
        <DeploymentSidebar mode="ssh"
          attention={result?.ok === false || (!reach?.unproven && reach?.ok === false)}
          portRange={nodePortValid ? `${nodePort}–${nodePort + portCount - 1}` : null}
          publicHost={remoteUrl.trim() || form.host.trim()}>
          <section className="card dl-panel">
            <header className="dl-panel-head"><h2>{t('Server connection')}</h2></header>
            <ul className="dl-checks">
              <CheckRow icon="dns" label={t('Target server')} pass={form.host.trim() ? true : undefined}>
                {form.host.trim() ? t('{host}, port {port}', { host: form.host.trim(), port: form.port }) : t('Enter the server address.')}
              </CheckRow>
              <CheckRow icon="key" label={t('Login details')} pass={credentialEntered && form.username.trim() ? true : undefined}>
                {t('{value}{username}. Use root or a user with passwordless sudo.', { value: secret.mode === 'key' ? t('SSH Key') : t('SSH Password'), username: form.username.trim() && ` ${t('for {username}', { username: form.username.trim() })}` })}
              </CheckRow>
              <CheckRow icon="link" label={t('Connection test')} pass={result?.ok}>
                {testing ? t('Testing SSH') : result?.ok ? t('SSH access verified.')
                  : result ? (result.message ? t(result.message) : t('Connection failed.')) : t('Test connection checks the login and reads host and Docker capacity when available.')}
              </CheckRow>
              <CheckRow icon="public" label={t('Public port test')} pass={reach?.unproven ? undefined : reach?.ok}>
                {testing ? t('Checking TCP and UDP') : !reach ? t('Test connection also checks that users reach ports {ports}.', { ports: nodePortValid ? `${nodePort}-${nodePort + portCount - 1}` : '…' })
                  : reach.ok ? (reach.unproven ? t(reach.unproven) : t('The server responded on every TCP and UDP port tested.')) : t(reach.message ?? '')}
              </CheckRow>
            </ul>
            {result?.capacity && <DeploymentCapacity capacity={result.capacity} />}
          </section>
        </DeploymentSidebar>
      </div>
    </div>
  );
}
