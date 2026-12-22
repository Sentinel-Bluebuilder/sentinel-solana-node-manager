import type { DockerDiskSpace } from '../../shared/types';

interface Usage { TotalSize?: number; Reclaimable?: number; TotalCount?: number }
interface DiskResponse {
  ImageUsage?: Usage;
  ContainerUsage?: Usage;
  VolumeUsage?: Usage;
  BuildCacheUsage?: Usage;
  LayersSize?: number;
  Images?: { Containers: number; Size: number; SharedSize: number }[] | null;
  Containers?: { SizeRw: number; State: string }[] | null;
  Volumes?: { UsageData?: { Size: number; RefCount: number } }[] | null;
  BuildCache?: { Shared: boolean; InUse: boolean; Size: number }[] | null;
}

const bytes = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;

function sum<T>(rows: T[] | null | undefined, size: (row: T) => number | undefined) {
  if (rows === undefined) return undefined;
  let total = 0;
  for (const row of rows ?? []) {
    const value = bytes(size(row));
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
}

/** API 1.52 added category totals. Older engines return individual objects and a shared image-layer total. */
export function diskSpaceSummary(data: DiskResponse): DockerDiskSpace {
  const summary = (usage: Usage) => ({
    count: usage.TotalCount ?? 0, bytes: bytes(usage.TotalSize ?? 0), reclaimable: bytes(usage.Reclaimable ?? 0),
  });
  return {
    images: data.ImageUsage ? summary(data.ImageUsage) : {
      count: data.Images === null ? 0 : data.Images?.length,
      bytes: bytes(data.LayersSize),
      reclaimable: sum(data.Images, i => i.Containers > 0 ? 0 :
        i.Containers === 0 && i.SharedSize >= 0 && i.Size >= i.SharedSize ? i.Size - i.SharedSize : undefined),
    },
    containers: data.ContainerUsage ? summary(data.ContainerUsage) : {
      count: data.Containers === null ? 0 : data.Containers?.length,
      bytes: sum(data.Containers, c => c.SizeRw),
      reclaimable: sum(data.Containers, c => ['created', 'removing', 'exited', 'dead'].includes(c.State) ? c.SizeRw : 0),
    },
    volumes: data.VolumeUsage ? summary(data.VolumeUsage) : {
      count: data.Volumes === null ? 0 : data.Volumes?.length,
      bytes: sum(data.Volumes, v => v.UsageData?.Size),
      reclaimable: sum(data.Volumes, v => v.UsageData && v.UsageData.RefCount > 0 ? 0 :
        v.UsageData?.RefCount === 0 ? v.UsageData.Size : undefined),
    },
    buildCache: data.BuildCacheUsage ? summary(data.BuildCacheUsage) : {
      count: data.BuildCache === null ? 0 : data.BuildCache?.length,
      bytes: sum(data.BuildCache, b => b.Shared ? 0 : b.Size),
      reclaimable: sum(data.BuildCache, b => b.Shared || b.InUse ? 0 : b.Size),
    },
  };
}
