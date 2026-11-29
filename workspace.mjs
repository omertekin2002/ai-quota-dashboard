import { readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDiagnostics, unitProperties, systemdTime } from './diagnostics.mjs';
import { createWorkspaceHistory, historyForApi, memoryLevel } from './workspace-history.mjs';
import { createAgentWorkflowMonitor } from './agent-workflow.mjs';
import { readFeatures } from './features.mjs';

const exec = promisify(execFile);
export const SERVICES = [
  { name: 'CLIProxyAPI', unit: 'sh.brew.cliproxyapi.service', scope: 'user' },
  { name: 'ngrok-proxy-llm', unit: 'ngrok-proxy-llm.service', scope: 'user' },
  { name: 'T3 Code', unit: 't3code.service', scope: 'user' },
  { name: 'Tailscale', unit: 'tailscaled.service', scope: 'system' },
  { name: 'Network watchdog', unit: 'net-watchdog.service', scope: 'user' },
];

async function text(file) {
  return readFile(file, 'utf8').then((s) => s.trim()).catch(() => null);
}
async function entries(dir) {
  return readdir(dir).then((names) => names.sort()).catch(() => []);
}
function number(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export async function command(file, args, { timeout = 4000, maxBuffer = 64 * 1024 } = {}) {
  try {
    const { stdout } = await exec(file, args, {
      timeout,
      maxBuffer,
      // systemctl prints timestamps in the local zone, and systemdTime() can't parse zone names such as CET or EEST.
      env: { ...process.env, LC_ALL: 'C', SYSTEMD_PAGER: 'cat', ...(path.basename(file) === 'systemctl' ? { TZ: 'UTC' } : {}) },
    });
    return stdout;
  } catch {
    return null;
  }
}

const SENSOR_ORDER = ['CPU', 'GPU', 'SSD'];
const byKind = (a, b) => SENSOR_ORDER.indexOf(a.name) - SENSOR_ORDER.indexOf(b.name);
const plausible = (celsius) => celsius != null && Number.isFinite(celsius) && celsius >= -40 && celsius <= 150;
// One reading per device: the hottest core / SSD sensor.
const hottest = (readings) => readings.filter(Boolean).sort((a, b) => b.celsius - a.celsius)[0] || null;

async function linuxTemperatures(sysRoot) {
  const base = path.join(sysRoot, 'class/hwmon');
  const names = { k10temp: 'CPU', coretemp: 'CPU', zenpower: 'CPU', amdgpu: 'GPU', nouveau: 'GPU', i915: 'GPU', nvme: 'SSD' };
  const sensors = (await Promise.all((await entries(base)).map(async (device) => {
    const dir = path.join(base, device);
    const name = names[await text(path.join(dir, 'name'))];
    if (!name) return null;
    return hottest(await Promise.all((await entries(dir)).filter((f) => /^temp\d+_input$/.test(f)).map(async (file) => {
      const [input, critical] = await Promise.all([
        text(path.join(dir, file)), text(path.join(dir, file.replace('_input', '_crit'))),
      ]);
      const value = number(input), crit = number(critical);
      if (value == null || !plausible(value / 1000)) return null;
      return { name, celsius: value / 1000, criticalCelsius: crit != null && crit > 0 ? crit / 1000 : null };
    })));
  }))).filter(Boolean);
  if (sensors.length) return sensors.sort(byKind);
  const thermal = path.join(sysRoot, 'class/thermal');
  return (await Promise.all((await entries(thermal)).filter((f) => /^thermal_zone\d+$/.test(f)).map(async (zone) => {
    const value = number(await text(path.join(thermal, zone, 'temp')));
    return value != null && plausible(value / 1000) ? { name: 'System', celsius: value / 1000, criticalCelsius: null } : null;
  }))).filter(Boolean);
}

// Under WSL there is no hwmon or thermal zone: the sensors belong to Windows, and Windows reads a CPU's only through a
// kernel driver. LibreHardwareMonitor, or an app built on it, publishes what it reads in WMI while it runs. Windows'
// own ACPI thermal zones need no driver, but many desktops have none. /proc/meminfo is the WSL VM's share of RAM, so
// the same query also reads Windows' own memory, which includes that VM.
export const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const WINDOWS_STATUS = `
$ErrorActionPreference = 'SilentlyContinue'
$ns = 'root/LibreHardwareMonitor'
$types = @{}
Get-CimInstance -Namespace $ns -ClassName Hardware | ForEach-Object { $types[[string]$_.Identifier] = [string]$_.HardwareType }
$sensors = @(Get-CimInstance -Namespace $ns -ClassName Sensor -Filter "SensorType='Temperature'" | ForEach-Object {
  $v = $_.Value
  @{ hardware = [string]$_.Parent; type = $types[[string]$_.Parent]; value = $(if ($null -ne $v -and -not [double]::IsNaN($v)) { [double]$v } else { $null }) }
})
$zones = @(Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation | ForEach-Object { [double]$_.HighPrecisionTemperature })
$os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize, FreePhysicalMemory, TotalVirtualMemorySize, FreeVirtualMemory
$memory = $(if ($os) { @{ total = $os.TotalVisibleMemorySize; free = $os.FreePhysicalMemory; commitLimit = $os.TotalVirtualMemorySize; commitFree = $os.FreeVirtualMemory } } else { $null })
ConvertTo-Json -Compress -Depth 4 -InputObject @{ sensors = $sensors; zones = $zones; memory = $memory }
`;
// -EncodedCommand (UTF-16LE base64), so no quoting has to survive the trip through WSL interop.
const WINDOWS_STATUS_ARGS = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_STATUS, 'utf16le').toString('base64')];

function windowsKind(type, hardware) {
  if (type === 'Cpu' || /^\/(amd|intel)cpu\//.test(hardware)) return 'CPU';
  if (/^Gpu/.test(type || '') || /^\/(gpu-|nvidiagpu|atigpu)/.test(hardware)) return 'GPU';
  if (type === 'Storage' || /^\/(nvme|hdd|ssd)\//.test(hardware)) return 'SSD';
  return null;
}

// LibreHardwareMonitor's readings, hottest per device as on Linux; else the ACPI zones, in tenths of a kelvin.
function windowsTemperatures(data) {
  const devices = new Map();
  for (const s of Array.isArray(data?.sensors) ? data.sensors : []) {
    const hardware = String(s?.hardware ?? ''), name = windowsKind(s?.type, hardware), celsius = number(s?.value);
    if (!name || !plausible(celsius)) continue;
    devices.set(hardware, hottest([devices.get(hardware), { name, celsius: Math.round(celsius * 10) / 10, criticalCelsius: null }]));
  }
  if (devices.size) return [...devices.values()].sort(byKind);
  return (Array.isArray(data?.zones) ? data.zones : []).map((tenthsKelvin) => {
    const celsius = Math.round(number(tenthsKelvin) - 2731.5) / 10;
    return number(tenthsKelvin) && plausible(celsius) ? { name: 'System', celsius, criticalCelsius: null } : null;
  }).filter(Boolean);
}

// Win32_OperatingSystem, in kB. "Used" is what Task Manager calls in use: everything but the available (free, zeroed
// and standby) pages. The commit charge, against physical memory plus the page file, is what Windows runs out of.
function windowsMemory(m) {
  const total = number(m?.total), free = number(m?.free), limit = number(m?.commitLimit), commitFree = number(m?.commitFree);
  if (!(total > 0) || free == null || free < 0 || free > total) return null;
  const commit = limit > 0 && commitFree != null && commitFree >= 0 && commitFree <= limit;
  return {
    totalBytes: total * 1024,
    availableBytes: free * 1024,
    usedBytes: (total - free) * 1024,
    usedPct: 100 * (1 - free / total),
    committedBytes: commit ? (limit - commitFree) * 1024 : null,
    commitLimitBytes: commit ? limit * 1024 : null,
  };
}

// What the PowerShell query printed. PowerShell that fails, times out or prints something else reads as no sensors
// and no memory reading, not as an error.
export function parseWindowsStatus(raw) {
  let data = null;
  try { data = JSON.parse(String(raw ?? '').replace(/^\uFEFF/, '')); } catch { /* not JSON */ }
  return { temperatures: windowsTemperatures(data), memory: windowsMemory(data?.memory) };
}

// Starting PowerShell costs Windows half a second or so of CPU, so each reading (every 30 seconds) asks it once.
async function windowsStatus(run) {
  return parseWindowsStatus(await run(POWERSHELL, WINDOWS_STATUS_ARGS, { timeout: 10_000 }));
}

async function isWsl(procRoot) {
  return /microsoft/i.test((await text(path.join(procRoot, 'sys/kernel/osrelease'))) || '');
}

async function memoryStatus(procRoot) {
  const raw = await text(path.join(procRoot, 'meminfo'));
  const values = Object.fromEntries([...String(raw || '').matchAll(/^(\w+):\s+(\d+) kB$/gm)].map((m) => [m[1], Number(m[2]) * 1024]));
  if (!values.MemTotal || values.MemAvailable == null) return null;
  return {
    totalBytes: values.MemTotal,
    availableBytes: values.MemAvailable,
    usedBytes: values.MemTotal - values.MemAvailable,
    usedPct: 100 * (1 - values.MemAvailable / values.MemTotal),
    swapUsedBytes: values.SwapTotal != null && values.SwapFree != null ? values.SwapTotal - values.SwapFree : null,
  };
}

export async function probeInternet(fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  const start = performance.now();
  try {
    // Either independent HTTPS endpoint can confirm connectivity; a redirect is not success.
    await Promise.any(['https://connectivitycheck.gstatic.com/generate_204', 'https://cp.cloudflare.com/generate_204'].map(async (url) => {
      const res = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
      if (res.status !== 204) throw new Error('Connectivity check failed');
    }));
    return { reachable: true, latencyMs: Math.round(performance.now() - start) };
  } catch {
    return { reachable: false, latencyMs: null };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function connectedNetwork(run) {
  // Keep the name last and disable nmcli's escaping so colons/backslashes in names survive.
  const raw = await run('nmcli', ['-t', '-e', 'no', '-f', 'TYPE,STATE,DEVICE,CONNECTION', 'device', 'status']);
  const devices = String(raw || '').split('\n').map((line) => {
    const [type, state, device, ...name] = line.split(':');
    return { type, state, device, name: name.join(':') };
  }).filter((d) => /^connected(?: \(externally\))?$/.test(d.state));
  // Ignore virtual adapters such as Tailscale, Docker bridges, and loopback.
  const device = devices.find((d) => d.type === 'ethernet') || devices.find((d) => d.type === 'wifi');
  if (!device) return { networkName: null, networkType: null, signalPct: null, linkRate: null, device: null };
  let name = device.name;
  let signalPct = null, linkRate = null;
  if (device.type === 'wifi') {
    // Read the associated SSID, which may differ from the saved connection profile's name.
    const wifi = await run('nmcli', ['-t', '-e', 'no', '-f', 'ACTIVE,SIGNAL,RATE,SSID', 'device', 'wifi', 'list', '--rescan', 'no', 'ifname', device.device]);
    const active = String(wifi || '').split('\n').find((line) => line.startsWith('yes:'));
    if (active) {
      const [, signal, rate, ...ssid] = active.split(':');
      name = ssid.join(':') || name;
      const n = number(signal);
      signalPct = n != null && n >= 0 && n <= 100 ? n : null;
      linkRate = rate || null;
    }
  }
  return { networkName: name || null, networkType: device.type, signalPct, linkRate, device: device.device };
}

async function internetStatus(run, probe, sysRoot) {
  const [raw, https, network] = await Promise.all([
    run('nmcli', ['-t', '-f', 'CONNECTIVITY', 'general']), probe(), connectedNetwork(run),
  ]);
  const connectivity = raw?.trim();
  const state = https.reachable ? 'online'
    : connectivity === 'portal' ? 'portal'
    : connectivity === 'none' ? 'offline'
    : ['full', 'limited'].includes(connectivity) ? 'limited' : 'unknown';
  const disconnections = network.device && /^[a-zA-Z0-9_.-]+$/.test(network.device)
    ? number(await text(path.join(sysRoot, 'class/net', network.device, 'carrier_down_count'))) : null;
  const { device, ...connection } = network;
  return { state, latencyMs: https.latencyMs, connectivity: connectivity || 'unknown', ...connection, disconnections };
}

// The SERVICES entries `names` picks, by name or unit, case ignored. Null picks all of them.
export function monitoredServices(names) {
  return names ? SERVICES.filter((s) => names.includes(s.name.toLowerCase()) || names.includes(s.unit.toLowerCase())) : SERVICES;
}

async function serviceStatus(run, monitored) {
  const groups = await Promise.all(['user', 'system'].map(async (scope) => {
    // Without a unit, `systemctl show` would describe the service manager itself.
    if (!monitored.some((s) => s.scope === scope)) return [];
    const args = [
      ...(scope === 'user' ? ['--user'] : []), 'show',
      ...monitored.filter((s) => s.scope === scope).map((s) => s.unit),
      '--property=Id,LoadState,ActiveState,SubState,NRestarts,ActiveEnterTimestamp', '--no-pager',
    ];
    const raw = await run('systemctl', args);
    const units = unitProperties(raw);
    return monitored.filter((s) => s.scope === scope).map((service) => {
      const u = units.get(service.unit);
      const state = !u ? 'unknown' : u.LoadState === 'not-found' ? 'not-found'
        : u.ActiveState === 'failed' ? 'failed'
        : u.LoadState !== 'loaded' ? 'unknown'
        : u.ActiveState === 'active' && u.SubState === 'running' ? 'running'
        : u.ActiveState === 'inactive' ? 'stopped'
        : ['activating', 'deactivating', 'reloading'].includes(u.ActiveState) ? u.ActiveState
        : u.ActiveState === 'active' ? u.SubState || 'unknown' : 'unknown';
      return { ...service, state, automaticRestarts: number(u?.NRestarts), startedAt: systemdTime(u?.ActiveEnterTimestamp) };
    });
  }));
  const services = groups.flat();
  return monitored.map((s) => services.find((v) => v.unit === s.unit));
}

// update.sh's own refusal when `git fetch` can't reach GitHub (DNS, network, a timeout). Any other refusal (local
// changes, wrong branch, detached HEAD, diverged main, a failed restart) is a real failure.
const FETCH_REFUSAL = /^ai-quota-dashboard-update: refusing: git fetch \S+ \S+ failed or timed out\b/m;
const ANY_REFUSAL = /^ai-quota-dashboard-update: refusing: /gm;

// Whether a failed run's journal lines show that it only couldn't fetch from GitHub. Null or unreadable output
// (journalctl missing, no access, no entries) is not evidence, so it stays a failure.
export function isFetchRefusal(lines) {
  const text = String(lines || '');
  return FETCH_REFUSAL.test(text) && (text.match(ANY_REFUSAL) || []).length === 1;
}

// Read-only view of deploy/'s updater units. Never starts, restarts or enables them. `classified` caches the
// journal reading of the last failed run, keyed by its exit time, so journalctl runs at most once per run.
async function autoUpdateStatus(run, classified) {
  const raw = await run('systemctl', ['--user', 'show', 'ai-quota-dashboard-update.service', 'ai-quota-dashboard-update.timer',
    '--property=Id,LoadState,ActiveState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp,LastTriggerUSec,NextElapseUSecRealtime', '--no-pager']);
  const units = unitProperties(raw);
  const service = units.get('ai-quota-dashboard-update.service'), timer = units.get('ai-quota-dashboard-update.timer');
  const unknown = { state: 'unknown', timerActive: null, lastRunAt: null, lastExitStatus: null, nextRunAt: null };
  if (!service || !timer) return unknown;
  if (service.LoadState === 'not-found') return { ...unknown, state: 'not-installed' };
  if (service.LoadState !== 'loaded' || !['loaded', 'not-found'].includes(timer.LoadState)) return unknown;
  const finishedAt = systemdTime(service.ExecMainExitTimestamp);
  const exitStatus = finishedAt ? number(service.ExecMainStatus) : null;
  let state = ['active', 'activating', 'deactivating', 'reloading'].includes(service.ActiveState) ? 'running'
    : service.ActiveState === 'failed' || (service.Result && service.Result !== 'success') ? 'failed'
    : !finishedAt ? 'never-run' : exitStatus !== 0 ? 'failed' : 'ok';
  const startedAt = systemdTime(service.ExecMainStartTimestamp);
  if (state === 'failed' && finishedAt && startedAt && startedAt <= finishedAt) {
    if (classified.finishedAt !== finishedAt) {
      // Only this run's lines: from its start to a second after it exited, the newest 20 at most.
      const lines = await run('journalctl', ['--user', '-u', 'ai-quota-dashboard-update.service',
        `--since=@${Math.floor(startedAt / 1000)}`, `--until=@${Math.floor(finishedAt / 1000) + 1}`, '-o', 'cat', '-n', '20', '--no-pager']);
      Object.assign(classified, { finishedAt, unreachable: isFetchRefusal(lines) });
    }
    if (classified.unreachable) state = 'unreachable';
  }
  return {
    state,
    // A missing timer means nothing schedules the updater, the same as a stopped one.
    timerActive: timer.LoadState === 'loaded' ? timer.ActiveState === 'active' : false,
    // The last completed run; a first run still in progress reports when the timer started it.
    lastRunAt: finishedAt ?? (state === 'running' ? systemdTime(timer.LastTriggerUSec) : null),
    lastExitStatus: exitStatus,
    nextRunAt: systemdTime(timer.NextElapseUSecRealtime),
  };
}

export function createWorkspaceMonitor({
  sysRoot = '/sys', procRoot = '/proc', run = command, probe = probeInternet,
  now = Date.now, platform = process.platform, fetchImpl = fetch, historyFile = null, workflowHome, repoRoot, t3Worktrees,
  // See features.mjs: which services to monitor (null: all), and whether the agent pipeline and the T7 drive exist here.
  services = null, agentPipeline = true, t7Backup = true,
} = {}) {
  let cache = null, inflight = null;
  const classified = { finishedAt: null, unreachable: false };
  const monitored = monitoredServices(services);
  const diagnostics = createDiagnostics({ procRoot, run, fetchImpl, now, units: monitored.map((s) => s.unit), t7Backup });
  const recordHistory = createWorkspaceHistory({ file: historyFile });
  const agentWorkflow = agentPipeline ? createAgentWorkflowMonitor({ procRoot, run, now, workflowHome, repoRoot, t3Worktrees }) : async () => null;
  return async function getStatus(force = false) {
    // Independent from the provider quota cache; coalesce concurrent requests.
    if (cache && now() - cache.generatedAt < (force ? 5000 : 15_000)) return cache;
    inflight ??= (async () => {
      if (platform !== 'linux') return { generatedAt: now(), supported: false };
      const wsl = await isWsl(procRoot);
      const [linuxSensors, windows, memory, internet, services, autoUpdate, model, uptime, diagnostic, workflow] = await Promise.all([
        linuxTemperatures(sysRoot), wsl ? windowsStatus(run) : null, memoryStatus(procRoot), internetStatus(run, probe, sysRoot),
        serviceStatus(run, monitored), autoUpdateStatus(run, classified), text(path.join(sysRoot, 'class/dmi/id/product_name')), text(path.join(procRoot, 'uptime')), diagnostics(), agentWorkflow(),
      ]);
      if (workflow) diagnostic.agentWorkflow = workflow;
      const snapshot = {
        generatedAt: now(), supported: true, model: model || 'Linux computer',
        uptimeSec: number(uptime?.split(/\s+/)[0]) ?? os.uptime(),
        // On WSL, sensors come from Windows; the page says what would make them readable. `memory` is the WSL VM's,
        // `windowsMemory` the whole PC's (null outside WSL, or when Windows doesn't answer).
        wsl, temperatures: linuxSensors.length || !windows ? linuxSensors : windows.temperatures, memory,
        windowsMemory: windows?.memory ?? null, internet, services, autoUpdate, diagnostics: diagnostic,
      };
      // The history keeps when GitHub became unreachable and when a run last succeeded, across restarts.
      const { autoUpdate: updateHistory, ...history } = await recordHistory(snapshot);
      if (autoUpdate && updateHistory) Object.assign(autoUpdate, updateHistory);
      snapshot.history = historyForApi(history);
      if (snapshot.diagnostics.backup) snapshot.diagnostics.backup.lastSuccessAt = snapshot.history.lastSuccessAt;
      snapshot.diagnostics.memoryLevel = memoryLevel(snapshot);
      return snapshot;
    })().then((value) => (cache = value)).finally(() => (inflight = null));
    return inflight;
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { agentPipeline, t7Backup, services } = readFeatures();
export const getWorkspaceStatus = createWorkspaceMonitor({ historyFile: path.join(HERE, '.cache', 'workspace-history.json'), agentPipeline, t7Backup, services });

export function startWorkspaceMonitoring() {
  const update = () => getWorkspaceStatus(true).catch(() => {});
  update();
  const timer = setInterval(update, 30_000);
  timer.unref();
  return timer;
}
