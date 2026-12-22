import { existsSync } from 'node:fs';
import os from 'node:os';
import fs from 'node:fs/promises';
import { app } from 'electron';
import type { LocalSystemReport } from '../../shared/types';
import { dockerHealth } from './docker';
import { freeMemoryBytes } from './free-memory';
import { log } from './logger';

/** Free space (GB) on the volume holding the app's data (node homes, metrics, store). */
async function freeDiskGb(): Promise<number | undefined> {
  try {
    const st = await fs.statfs(app.getPath('userData'));
    // 1024-based like Windows and the memory figures; 1e9 read 305 GB where Windows says 284.
    return Math.round((Number(st.bavail) * Number(st.bsize)) / (1024 ** 3 / 10)) / 10;
  } catch (err) {
    log.debug('statfs failed', { err: (err as Error).message });
    return undefined;
  }
}

/**
 * Linux has no Docker Desktop to ask: a stopped Docker Engine is still installed when its program
 * or its socket file is there. Without this, a stopped service read "Not installed".
 */
function linuxDockerPresent(): boolean {
  if (process.platform !== 'linux') return false;
  return ['/usr/bin/docker', '/usr/local/bin/docker', '/snap/bin/docker', '/var/run/docker.sock', '/run/docker.sock'].some((p) => existsSync(p));
}

function memoryManufacturer(manufacturer?: string, partNumber?: string): string {
  const reported = manufacturer?.trim().replace(/\s+/g, ' ') ?? '';
  if (reported.length <= 64 && /[a-z]/i.test(reported) &&
      !/^(?:0x)?[0-9a-f]{4,}$/i.test(reported) &&
      !/^(?:unknown|unspecified|none|n\/?a|not (?:specified|available|reported)|default string|to be filled by o\.?e\.?m\.?)$/i.test(reported)) {
    return reported;
  }
  // Some firmware omits Manufacturer but spells out the brand in PartNumber.
  const brandPrefix = /^(Timetec|Corsair|Samsung)(?=\s|$)/i.exec(partNumber?.trim() ?? '');
  return brandPrefix?.[1] ?? '';
}

function commonModuleValue(values: string[]): string | undefined {
  const first = values[0];
  return first && values.every(value => value.toLowerCase() === first.toLowerCase()) ? first : undefined;
}

async function readMemoryHardware(): Promise<LocalSystemReport['memoryHardware']> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const modules = await Promise.race([
      import('systeminformation').then(({ default: si }) => si.memLayout()),
      new Promise<[]>(resolve => { timeout = setTimeout(() => resolve([]), 2_000); }),
    ]);
    const installed = modules.filter(module => module.size > 0);
    const manufacturer = commonModuleValue(installed.map(module => memoryManufacturer(module.manufacturer, module.partNum)));
    const type = commonModuleValue(installed.map(module => {
      const reported = module.type?.trim().toUpperCase() ?? '';
      return /^(?:LP)?DDR(?:[2-5]X?)?$/.test(reported) ? reported : '';
    }));
    return manufacturer || type ? { manufacturer, type } : undefined;
  } catch (err) {
    log.debug('memory identity unavailable', { err: (err as Error).message });
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Single source of truth for `LocalSystemReport`. The IPC handler and the
 * CLI registry both call this so the System page and the `system status`
 * CLI command always agree.
 */
export async function buildLocalSystemReport(includeMemoryHardware = false): Promise<LocalSystemReport> {
  const platform = os.platform();
  const arch = os.arch();
  const memMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(freeMemoryBytes() / (1024 * 1024));
  const cpus = os.cpus();
  // Some Windows / VM kernels pad the model with trailing whitespace and
  // double spaces ("AMD Ryzen 9 7940HS w/ Radeon 780M Graphics     ").
  const rawModel = cpus[0]?.model?.replace(/\s+/g, ' ').trim() ?? '';
  const cpuModel = rawModel.length > 0 ? rawModel : 'Unknown CPU';
  const cpuCores = cpus.length;
  const cpuSpeedMhz = cpus[0]?.speed ?? 0;

  const osLabel =
    platform === 'darwin'
      ? `macOS ${os.release()}`
      : platform === 'linux'
        ? `Linux ${os.release()}`
        : platform === 'win32'
          ? os.version() // "Windows 11 Home"; os.release() says 10.0.x on Windows 11 too
          : `${platform} ${os.release()}`;

  const [health, diskFree, memoryHardware] = await Promise.all([
    dockerHealth(),
    freeDiskGb(),
    includeMemoryHardware ? readMemoryHardware() : undefined,
  ]);
  const dockerReachable = health.reachable;
  const wsl2Backend =
    platform === 'win32' && (health.desktop?.installed ?? false);

  return {
    osCompatible: ['darwin', 'linux', 'win32'].includes(platform),
    osLabel,
    platform,
    arch,
    memoryMb: memMb,
    memoryOk: memMb >= 2048,
    ...(memoryHardware && { memoryHardware }),
    freeMemoryMb: freeMb,
    cpuModel,
    cpuCores,
    cpuSpeedMhz,
    diskFreeGb: diskFree,
    // The node image is ~1 GB and each node home a few MB; 5 GB keeps a build comfortable.
    diskOk: diskFree === undefined ? true : diskFree >= 5,
    dockerInstalled: dockerReachable || (health.desktop?.installed ?? false) || linuxDockerPresent(),
    dockerVersion: health.version,
    dockerReachable,
    dockerError: health.error,
    dockerReason: health.reason,
    dockerDesktop: health.desktop,
    wsl2Backend,
    // CQAP detection mechanism is not yet decided. Keeping this isolated
    // so when the product call lands (image-flag / sidecar / endpoint /
    // chain-marker) only this block changes.
    cqap: 'unknown',
    cqapDetail: 'This build does not detect CQAP.',
  };
}

