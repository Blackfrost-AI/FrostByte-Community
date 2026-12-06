/** Read a small allowlist of hardware facts. No serials, UUIDs, MAC addresses, or cloud lookup. */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { identifyDevice } from '../shared/device-models.js';

const execute = promisify(execFile);
function cpuList(value) {
  const ids = new Set();
  for (const part of value.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!match) return [];
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (last < first || last > 4095) return [];
    for (let id = first; id <= last; id++) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}
async function linuxCoreCount(text) {
  const cpus = cpuList(await text('/sys/devices/system/cpu/online'));
  const cores = new Set();
  // core IDs can repeat across ARM clusters. Kernel sibling membership identifies
  // the actual physical core on both SMT x86 and heterogeneous ARM machines.
  for (let offset = 0; offset < cpus.length; offset += 32) {
    const rows = await Promise.all(cpus.slice(offset, offset + 32).map(async id => {
      const dir = `/sys/devices/system/cpu/cpu${id}/topology/`;
      const siblings = cpuList(await text(dir + 'core_cpus_list') || await text(dir + 'thread_siblings_list'));
      return siblings.includes(id) ? siblings.join(',') : '';
    }));
    if (rows.some(row => !row)) return 0;
    rows.forEach(row => cores.add(row));
  }
  return cores.size;
}
export async function readDeviceInfo({ platform = process.platform, architecture = os.arch(), memoryBytes = os.totalmem(), cpuCores = 0, logicalCpuCount = os.cpus().length, run = execute, read = fs.readFile, env = process.env } = {}) {
  const command = async (file, args) => { try { return String((await run(file, args, { timeout: 4000, maxBuffer: 64 * 1024, windowsHide: true })).stdout || '').trim(); } catch { return ''; } };
  const text = async path => { try { return String(await read(path, 'utf8')).replace(/\0/g, '').trim().slice(0, 160); } catch { return ''; } };
  const info = { platform, architecture, memoryBytes, cpuCores, logicalCpuCount };
  if (platform === 'darwin') {
    const [modelIdentifier, chip, osVersion, graphics, physicalCores, wiredLimitMb] = await Promise.all([
      command('/usr/sbin/sysctl', ['-n', 'hw.model']), command('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string']), command('/usr/bin/sw_vers', ['-productVersion']),
      // Apple's mini detail level excludes personal information. Only GPU facts
      // below survive parsing; connected-display details are never retained.
      command('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-detailLevel', 'mini', '-json', '-timeout', '3']),
      command('/usr/sbin/sysctl', ['-n', 'hw.physicalcpu']),
      command('/usr/sbin/sysctl', ['-n', 'iogpu.wired_limit_mb']),
    ]);
    let displays = []; try { displays = JSON.parse(graphics).SPDisplaysDataType || []; } catch {}
    const gpus = Array.isArray(displays) ? displays.slice(0, 16).map(gpu => {
      const entry = { name: gpu.sppci_model || gpu._name, cores: Number(gpu.sppci_cores), source: 'system' };
      const vramRaw = gpu.spdisplays_vram || gpu._spdisplays_vram || gpu.spdisplays_vram_shared;
      const vramBytes = parseHumanVramBytes(vramRaw);
      if (vramBytes > 0) { entry.vramBytes = vramBytes; entry.vramProvenance = 'measured'; }
      return entry;
    }) : [];
    const appleSilicon = architecture === 'arm64' || /apple\s+m\d/i.test(chip);
    const parsedWiredMb = Number.parseInt(wiredLimitMb, 10);
    if (appleSilicon) {
      info.unifiedMemory = true;
      if (Number.isSafeInteger(parsedWiredMb) && parsedWiredMb > 0) {
        info.gpuMemoryLimitBytes = parsedWiredMb * 1024 * 1024;
        info.gpuMemoryLimitProvenance = 'measured';
      } else if (memoryBytes > 0) {
        // macOS Metal recommendedMaxWorkingSetSize defaults to ~75% of RAM on >=36 GiB systems
        // and ~67% on smaller unified-memory Macs when iogpu.wired_limit_mb is unset (0).
        const ratio = memoryBytes >= 36 * 1024 ** 3 ? 0.75 : 0.67;
        info.gpuMemoryLimitBytes = Math.floor((memoryBytes * ratio) / (1024 * 1024)) * 1024 * 1024;
        info.gpuMemoryLimitProvenance = 'estimated';
      }
    }
    Object.assign(info, { modelIdentifier, chip, osVersion, gpus, cpuCores: Number(physicalCores) || cpuCores });
  } else if (platform === 'linux') {
    const [vendor, modelIdentifier, deviceTree, release, physicalCores] = await Promise.all([
      text('/sys/class/dmi/id/sys_vendor'), text('/sys/class/dmi/id/product_name'), text('/proc/device-tree/model'), text('/etc/os-release'),
      linuxCoreCount(text),
    ]);
    // Docker's /etc/os-release describes its base image, not the user's host.
    // The managed Linux installer supplies only the host's public OS label.
    const osVersion = env.FROSTBYTE_HOST_OS || release.match(/^PRETTY_NAME="?([^"\r\n]+)/m)?.[1] || os.release();
    // Managed Docker companions receive only names/VRAM from the host's GPU query;
    // this does not grant the container GPU access or require NVIDIA drivers in it.
    let gpus = []; try { gpus = JSON.parse(env.FROSTBYTE_HOST_GPUS || '[]'); } catch {}
    if (!Array.isArray(gpus) || !gpus.length) {
      // Absolute system paths only — same bare-name planting defense as the
      // Windows PowerShell launch below. First installed location with output wins.
      let raw = '';
      for (const bin of ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi', '/opt/bin/nvidia-smi']) {
        const out = await command(bin, ['--query-gpu=name,memory.total,memory.free,compute_cap', '--format=csv,noheader,nounits']);
        if (out) { raw = out; break; }
      }
      if (raw) {
        gpus = parseNvidiaSmiCsv(raw);
      } else {
        // Best-effort AMD ROCm / DRM sysfs VRAM read (read-only, never throws).
        gpus = await readLinuxAmdGpus(text);
      }
    }
    Object.assign(info, { vendor, modelIdentifier, reportedModel: env.FROSTBYTE_HOST_MODEL || modelIdentifier || deviceTree, chip: os.cpus()[0]?.model || '', osVersion, gpus, cpuCores: physicalCores || cpuCores });
  } else if (platform === 'win32') {
    // Explicit properties keep serial numbers and hardware UUIDs out of the process output.
    // Security fix (external report #5): launch PowerShell by absolute system
    // path, never by bare name — a bare-name lookup searches the app/CWD
    // first on Windows and can execute a planted powershell.exe.
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const psScript = [
      '$c=Get-CimInstance Win32_ComputerSystem -Property Manufacturer,Model,SystemFamily,PCSystemType;',
      '$e=Get-CimInstance Win32_SystemEnclosure -Property ChassisTypes;',
      '$p=@(Get-CimInstance Win32_Processor -Property Name,NumberOfCores);',
      '$reg=@{}; try { Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*" -ErrorAction SilentlyContinue | ForEach-Object { if ($_.DriverDesc -and $_."HardwareInformation.qwMemorySize") { $reg[$_.DriverDesc]=[int64]$_."HardwareInformation.qwMemorySize" } } } catch {};',
      '$nv=@{}; foreach($b in @("$env:SystemRoot\\System32\\nvidia-smi.exe","C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe")) { if (Test-Path $b) { try { & $b --query-gpu=name,memory.total,memory.free,compute_cap --format=csv,noheader,nounits | ForEach-Object { $parts=$_ -split ","; if ($parts.Length -ge 2) { $n=$parts[0].Trim(); $tot=0; $free=0; [void][double]::TryParse($parts[1].Trim(),[ref]$tot); if ($parts.Length -ge 3) { [void][double]::TryParse($parts[2].Trim(),[ref]$free) }; $cc=if($parts.Length -ge 4){$parts[3].Trim()}else{""}; $nv[$n]=@{total=[int64]($tot*1048576);free=[int64]($free*1048576);cc=$cc} } }; break } catch {} } };',
      '$g=@(Get-CimInstance Win32_VideoController -Property Name,AdapterRAM | ForEach-Object { $n=$_.Name; $o=@{name=$n;source="system"}; if ($nv.ContainsKey($n) -and $nv[$n].total -gt 0) { $o.vramBytes=$nv[$n].total; if($nv[$n].free -gt 0){$o.vramFreeBytes=$nv[$n].free}; $o.vramProvenance="measured"; if($nv[$n].cc){$o.computeCap=$nv[$n].cc} } elseif ($reg.ContainsKey($n) -and $reg[$n] -gt 0) { $o.vramBytes=$reg[$n]; $o.vramProvenance="measured" } elseif ($_.AdapterRAM -gt 0) { $o.vramBytes=[int64]$_.AdapterRAM; $o.vramProvenance="declared" }; $o });',
      '@{vendor=$c.Manufacturer;model=$c.Model;family=$c.SystemFamily;systemType=$c.PCSystemType;chassis=@($e.ChassisTypes);gpus=$g;chip=(($p | ForEach-Object {$_.Name}) -join " + ");cpuCores=($p | Measure-Object -Property NumberOfCores -Sum).Sum}|ConvertTo-Json -Depth 4 -Compress',
    ].join(' ');
    const output = await command(powershell, ['-NoProfile', '-NonInteractive', '-Command', psScript]);
    let hardware = {}; try { hardware = JSON.parse(output); } catch {}
    const portable = hardware.systemType === 2 || (Array.isArray(hardware.chassis) && hardware.chassis.some(type => [8, 9, 10, 11, 14, 30, 31, 32].includes(type)));
    const family = typeof hardware.family === 'string' && !/^(?:default string|to be filled by o\.e\.m\.|system family)$/i.test(hardware.family.trim()) ? hardware.family.trim() : '';
    const gpus = Array.isArray(hardware.gpus) ? hardware.gpus.filter(gpu => !/USB.*Graphic|DisplayLink|Remote Display|Indirect Display|Virtual Display/i.test(gpu?.name || '')) : [];
    Object.assign(info, { vendor: hardware.vendor, modelIdentifier: hardware.model, reportedModel: family ? [hardware.vendor, family].filter(Boolean).join(' ') : hardware.model, chip: hardware.chip || os.cpus()[0]?.model || '', cpuCores: Number(hardware.cpuCores) || cpuCores, osVersion: os.release(), formFactor: portable ? 'laptop' : 'desktop', gpus });
  }
  return identifyDevice(info);
}

function parseHumanVramBytes(raw) {
  if (typeof raw !== 'string') return 0;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(MB|MiB|GB|GiB)$/i);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const unit = match[2].toLowerCase();
  return Math.round(value * (unit.startsWith('g') ? 1024 ** 3 : 1024 ** 2));
}

export function parseNvidiaSmiCsv(raw) {
  const gpus = [];
  for (const line of String(raw || '').split('\n').slice(0, 16)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',').map(part => part.trim());
    const name = parts[0];
    if (!name) continue;
    const entry = { name, source: 'system' };
    const totalMiB = Number(parts[1]);
    if (Number.isFinite(totalMiB) && totalMiB > 0) {
      entry.vramBytes = Math.round(totalMiB * 1024 * 1024);
      entry.vramProvenance = 'measured';
    }
    const freeMiB = Number(parts[2]);
    if (Number.isFinite(freeMiB) && freeMiB >= 0 && parts[2] !== '' && !/^\[?n\/a/i.test(parts[2])) {
      entry.vramFreeBytes = Math.round(freeMiB * 1024 * 1024);
    }
    if (parts[3] && /^\d{1,2}\.\d{1,2}$/.test(parts[3])) {
      entry.computeCap = parts[3];
    }
    gpus.push(entry);
  }
  return gpus;
}

async function readLinuxAmdGpus(readText) {
  const gpus = [];
  for (let i = 0; i < 8; i++) {
    const vendorId = (await readText(`/sys/class/drm/card${i}/device/vendor`)).toLowerCase();
    if (vendorId !== '0x1002') continue;
    const vramRaw = await readText(`/sys/class/drm/card${i}/device/mem_info_vram_total`);
    const usedRaw = await readText(`/sys/class/drm/card${i}/device/mem_info_vram_used`);
    const vramBytes = Number.parseInt(vramRaw, 10);
    const usedBytes = Number.parseInt(usedRaw, 10);
    const product = await readText(`/sys/class/drm/card${i}/device/product_name`);
    const entry = { name: product || `AMD Radeon GPU #${i}`, source: 'system' };
    if (Number.isSafeInteger(vramBytes) && vramBytes > 0) {
      entry.vramBytes = vramBytes;
      entry.vramProvenance = 'measured';
      if (Number.isSafeInteger(usedBytes) && usedBytes >= 0 && usedBytes <= vramBytes) {
        entry.vramFreeBytes = vramBytes - usedBytes;
      }
    }
    gpus.push(entry);
  }
  return gpus;
}

let cached;
export function fallbackDeviceInfo() {
  return identifyDevice({
    platform: process.platform,
    architecture: os.arch(),
    memoryBytes: os.totalmem(),
    logicalCpuCount: os.cpus().length,
    chip: os.cpus()[0]?.model || '',
    osVersion: os.release(),
  });
}

export function boundedDeviceInfo({ probe = readDeviceInfo, fallback = fallbackDeviceInfo, timeoutMs = 6000 } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    // This deadline is part of the returned promise's progress guarantee. Keep
    // it referenced so a quiet process cannot exit while a caller awaits it.
    const timer = setTimeout(() => finish(fallback()), timeoutMs);
    Promise.resolve().then(probe).then(finish, () => finish(fallback()));
  });
}

export function getDeviceInfo() { return cached ||= boundedDeviceInfo(); }
