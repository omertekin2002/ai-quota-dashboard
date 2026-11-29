import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { command, createWorkspaceMonitor, monitoredServices, parseWindowsStatus, POWERSHELL, probeInternet } from '../workspace.mjs';
import { readFeatures } from '../features.mjs';

async function fixture(t, files = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quota-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, value] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${value}\n`);
  }
  return {
    sysRoot: path.join(root, 'sys'), procRoot: path.join(root, 'proc'), platform: 'linux',
    workflowHome: path.join(root, 'workflow'), repoRoot: path.join(root, 'repo'), t3Worktrees: path.join(root, 't3'),
    run: async () => null, probe: async () => ({ reachable: false, latencyMs: null }),
    fetchImpl: async () => new Response('{}', { status: 503 }),
  };
}

test('reads the hottest CPU sensor and memory available for actual work', async (t) => {
  const monitor = createWorkspaceMonitor(await fixture(t, {
    'sys/class/hwmon/hwmon4/name': 'k10temp',
    'sys/class/hwmon/hwmon4/temp1_input': '52125',
    'sys/class/hwmon/hwmon4/temp2_input': '61000',
    'sys/class/hwmon/hwmon4/temp2_crit': '95000',
    'sys/class/hwmon/hwmon4/temp3_input': 'not a sensor reading',
    'sys/class/hwmon/hwmon7/name': 'nvme',
    'sys/class/hwmon/hwmon7/temp1_input': '33850',
    'sys/class/dmi/id/product_name': 'HP test laptop',
    'proc/meminfo': 'MemTotal:       8000 kB\nMemFree:        1000 kB\nMemAvailable:   3000 kB\nSwapTotal:      2000 kB\nSwapFree:       1500 kB',
    'proc/uptime': '12345.67 100000',
  }));
  const result = await monitor();
  assert.equal(result.model, 'HP test laptop');
  assert.equal(result.uptimeSec, 12345.67);
  assert.equal(result.power, undefined);
  assert.equal(result.wsl, false);
  assert.deepEqual(result.temperatures.map((s) => [s.name, s.celsius]), [['CPU', 61], ['SSD', 33.85]]);
  assert.equal(result.temperatures[0].criticalCelsius, 95);
  assert.equal(result.memory.usedBytes, 5000 * 1024);
  assert.equal(result.memory.usedPct, 62.5);
  assert.equal(result.memory.swapUsedBytes, 500 * 1024);
});

test('missing hardware and unavailable commands stay unknown rather than healthy or zero', async (t) => {
  const result = await createWorkspaceMonitor(await fixture(t))();
  assert.deepEqual(result.temperatures, []);
  assert.equal(result.memory, null);
  assert.equal(result.internet.state, 'unknown');
  assert.equal(result.internet.networkName, null);
  assert.ok(result.services.every((s) => s.state === 'unknown'));
});

// What the PowerShell query prints: LibreHardwareMonitor's WMI sensors, and Win32_OperatingSystem's memory in kB.
const WIN_MEMORY = { total: 16 * 1024 ** 2, free: 4 * 1024 ** 2, commitLimit: 28 * 1024 ** 2, commitFree: 7 * 1024 ** 2 };
const LHM = JSON.stringify({ zones: [], memory: WIN_MEMORY, sensors: [
  { hardware: '/amdcpu/0', type: 'Cpu', value: 48.25 }, { hardware: '/amdcpu/0', type: 'Cpu', value: 51.5 },
  { hardware: '/amdcpu/0', type: 'Cpu', value: null }, { hardware: '/gpu-amd/0', type: 'GpuAmd', value: 40 },
  { hardware: '/nvme/0', type: 'Storage', value: 38 }, { hardware: '/nvme/1', type: 'Storage', value: 36 },
  { hardware: '/lpc/nct6798d', type: 'SuperIO', value: 30 }, { hardware: '/amdcpu/0', type: 'Cpu', value: 400 },
] });

test('under WSL, temperatures and Windows memory come from one PowerShell query per reading', async (t) => {
  const calls = [];
  let now = 1_800_000_000_000, answer = `\uFEFF${LHM}\r\n`;
  const options = await fixture(t, {
    'proc/sys/kernel/osrelease': '6.18.58.1-microsoft-standard-WSL2',
    'proc/meminfo': 'MemTotal: 8000 kB\nMemAvailable: 6000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB',
  });
  const monitor = createWorkspaceMonitor({ ...options, now: () => now,
    run: async (file, args, opts) => { if (file === POWERSHELL) { calls.push({ args, opts }); return answer; } return null; } });
  const result = await monitor();
  assert.equal(result.wsl, true);
  // The hottest plausible reading per device, CPU first; the Super I/O chip's board sensors aren't CPU, GPU or SSD.
  assert.deepEqual(result.temperatures.map((s) => [s.name, s.celsius, s.criticalCelsius]),
    [['CPU', 51.5, null], ['GPU', 40, null], ['SSD', 38, null], ['SSD', 36, null]]);
  // The WSL VM's memory still comes from /proc/meminfo; Windows' is the whole PC's.
  assert.equal(result.memory.totalBytes, 8000 * 1024);
  assert.deepEqual(result.windowsMemory, {
    totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, usedBytes: 12 * 1024 ** 3, usedPct: 75,
    committedBytes: 21 * 1024 ** 3, commitLimitBytes: 28 * 1024 ** 3,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(calls[0].args[3], 'base64').toString('utf16le');
  for (const part of ['root/LibreHardwareMonitor', "SensorType='Temperature'", 'Win32_OperatingSystem', 'FreePhysicalMemory']) assert.ok(script.includes(part), part);
  assert.equal(calls[0].opts.timeout, 10_000);

  // LibreHardwareMonitor stops: Windows' ACPI zones, in tenths of a kelvin, are next; none means no reading. Memory is
  // still read, so PowerShell is asked with every reading.
  answer = JSON.stringify({ sensors: [], zones: [3131, 0], memory: WIN_MEMORY });
  now += 20_000;
  assert.deepEqual((await monitor()).temperatures, [{ name: 'System', celsius: 40, criticalCelsius: null }]);
  answer = JSON.stringify({ sensors: [], zones: [], memory: { ...WIN_MEMORY, free: 1024 ** 2, commitFree: null } });
  now += 20_000;
  const empty = await monitor();
  assert.deepEqual(empty.temperatures, []);
  // Without a readable commit charge, only physical memory is shown.
  assert.deepEqual([empty.windowsMemory.usedPct, empty.windowsMemory.committedBytes, empty.windowsMemory.commitLimitBytes], [93.75, null, null]);
  assert.equal(calls.length, 3);

  // PowerShell that fails, times out or prints something else reads as no sensors and no memory, not as an error.
  answer = null;
  now += 20_000;
  assert.deepEqual([(await monitor()).temperatures, (await monitor()).windowsMemory], [[], null]);
  for (const raw of [null, '', 'Get-CimInstance : Invalid namespace', '{"sensors":"x","memory":"y"}', '{"memory":{"total":0,"free":0}}', '{"memory":{"total":100,"free":200}}']) {
    assert.deepEqual(parseWindowsStatus(raw), { temperatures: [], memory: null }, String(raw));
  }
});

test('Linux sensors win under WSL, and outside WSL PowerShell is never started', async (t) => {
  for (const [osrelease, wsl] of [['6.18.58.1-microsoft-standard-WSL2', true], ['6.8.0-45-generic', false]]) {
    let started = false;
    const options = await fixture(t, {
      'proc/sys/kernel/osrelease': osrelease,
      'sys/class/hwmon/hwmon0/name': 'k10temp',
      'sys/class/hwmon/hwmon0/temp1_input': '45000',
    });
    const result = await createWorkspaceMonitor({ ...options, run: async (file) => { started ||= file === POWERSHELL; return file === POWERSHELL ? LHM : null; } })();
    assert.deepEqual(result.temperatures.map((s) => [s.name, s.celsius]), [['CPU', 45]], osrelease);
    // Under WSL, PowerShell still reads Windows' memory.
    assert.equal(started, wsl, osrelease);
    assert.equal(result.windowsMemory?.usedPct ?? null, wsl ? 75 : null, osrelease);
  }
  let started = false;
  const plain = await fixture(t, { 'proc/sys/kernel/osrelease': '6.8.0-45-generic' });
  const result = await createWorkspaceMonitor({ ...plain, run: async (file) => { started ||= file === POWERSHELL; return null; } })();
  assert.deepEqual([result.temperatures, result.windowsMemory], [[], null]);
  assert.equal(started, false);
});

test('/api/workspace serves the trimmed history view with its totals and span', async (t) => {
  const options = await fixture(t), historyFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'quota-workspace-history-')), 'history.json');
  t.after(() => rm(path.dirname(historyFile), { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  // 40 one-off service restarts over the last day, from a history saved by this build.
  const events = Array.from({ length: 40 }, (_, i) => ({ id: `${now - (i + 1) * 30 * 60_000}:t3code.service:T3 Code restarted`, timestamp: now - (i + 1) * 30 * 60_000, level: 'warning', title: 'T3 Code restarted' }));
  await writeFile(historyFile, JSON.stringify({ version: 1, events, samples: [], previous: null, lastSuccessAt: null, startedAt: now - 2 * 86400_000, droppedAt: null }));
  const { history } = await createWorkspaceMonitor({ ...options, historyFile, now: () => now })();
  assert.equal(history.events.length, 20);
  assert.equal(history.eventCount, 41); // plus the monitoring-started marker
  assert.deepEqual([history.episodes.length, history.episodeCount], [20, 40]);
  assert.deepEqual([history.oldestAt, history.trimmed, history.eventLimit], [now - 2 * 86400_000, false, 1000]);
});

test('reports stopped, failed, missing, and starting services distinctly from running', async (t) => {
  const options = await fixture(t);
  const states = {
    'sh.brew.cliproxyapi.service': ['loaded', 'active', 'running'],
    'ngrok-proxy-llm.service': ['loaded', 'failed', 'failed'],
    't3code.service': ['loaded', 'inactive', 'dead'],
    'tailscaled.service': ['not-found', 'inactive', 'dead'],
    'net-watchdog.service': ['loaded', 'activating', 'start'],
  };
  options.run = async (file, args) => file === 'systemctl' ? args.filter((a) => a.endsWith('.service')).map((unit) => {
    const [load, active, sub] = states[unit] || ['not-found', 'inactive', 'dead'];
    return `Id=${unit}\nLoadState=${load}\nActiveState=${active}\nSubState=${sub}`;
  }).join('\n\n') : null;
  const result = await createWorkspaceMonitor(options)();
  assert.deepEqual(result.services.map((s) => s.state), ['running', 'failed', 'stopped', 'not-found', 'activating']);
});

test('failed HTTPS checks never claim internet is online from a network link alone', async (t) => {
  const options = await fixture(t);
  for (const [connectivity, expected] of [['full', 'limited'], ['limited', 'limited'], ['portal', 'portal'], ['none', 'offline'], ['unknown', 'unknown']]) {
    const result = await createWorkspaceMonitor({ ...options, run: async (file) => file === 'nmcli' ? `${connectivity}\n` : null })();
    assert.equal(result.internet.state, expected);
  }
  const result = await createWorkspaceMonitor({ ...options, probe: async () => ({ reachable: true, latencyMs: 42 }) })();
  assert.equal(result.internet.state, 'online');
  assert.equal(result.internet.latencyMs, 42);
});

test('shows the associated Wi-Fi SSID, preserving punctuation and ignoring virtual adapters', async (t) => {
  const options = await fixture(t);
  options.run = async (file, args) => {
    if (file !== 'nmcli') return null;
    if (args.includes('CONNECTIVITY')) return 'full\n';
    if (args.includes('TYPE,STATE,DEVICE,CONNECTION')) return 'tun:connected (externally):tailscale0:tailscale0\nbridge:connected (externally):docker0:docker0\nwifi:connected:wlo1:Saved profile\n';
    if (args.includes('ACTIVE,SIGNAL,RATE,SSID')) return 'no:20:100 Mbit/s:Guest\nyes:54:1170 Mbit/s:Studio:West\\WiFi\n';
    return null;
  };
  const result = await createWorkspaceMonitor(options)();
  assert.equal(result.internet.networkName, 'Studio:West\\WiFi');
  assert.equal(result.internet.networkType, 'wifi');
  assert.equal(result.internet.signalPct, 54);
  assert.equal(result.internet.linkRate, '1170 Mbit/s');
});

test('shows wired connection names and clears the network name after disconnecting', async (t) => {
  const options = await fixture(t);
  let devices = 'ethernet:connected:eno1:Office LAN\n';
  options.run = async (file, args) => file === 'nmcli' && args.includes('TYPE,STATE,DEVICE,CONNECTION') ? devices : null;
  const connected = await createWorkspaceMonitor(options)();
  assert.equal(connected.internet.networkName, 'Office LAN');
  assert.equal(connected.internet.networkType, 'ethernet');
  devices = 'tun:connected (externally):tailscale0:tailscale0\nwifi:disconnected:wlo1:\n';
  const disconnected = await createWorkspaceMonitor(options)();
  assert.equal(disconnected.internet.networkName, null);
  assert.equal(disconnected.internet.networkType, null);
});

test('connectivity accepts either HTTPS endpoint and rejects redirects / error pages', async () => {
  const result = await probeInternet(async (url) => ({ status: url.includes('gstatic') ? 503 : 204 }));
  assert.equal(result.reachable, true);
  assert.equal((await probeInternet(async () => ({ status: 302 }))).reachable, false);
  assert.equal((await probeInternet(async () => { throw new Error('DNS unavailable'); })).reachable, false);
});

test('concurrent readers share collection and manual refresh has a five-second limit', async (t) => {
  const options = await fixture(t);
  let time = 100_000, probes = 0;
  const monitor = createWorkspaceMonitor({ ...options, now: () => time, probe: async () => {
    probes++;
    return { reachable: true, latencyMs: 1 };
  } });
  const [first, concurrent] = await Promise.all([monitor(), monitor(true)]);
  assert.equal(first, concurrent);
  assert.equal(probes, 1);
  time += 4999;
  assert.equal(await monitor(true), first);
  time += 1;
  assert.notEqual(await monitor(true), first);
  assert.equal(probes, 2);
  time += 14_999;
  await monitor();
  assert.equal(probes, 2);
  time += 1;
  await monitor();
  assert.equal(probes, 3);
});

test('non-Linux hosts keep the quota dashboard usable without executing Linux commands', async () => {
  const result = await createWorkspaceMonitor({ platform: 'darwin', run: () => { throw new Error('must not run'); } })();
  assert.equal(result.supported, false);
});

// `systemctl --user show` for deploy/'s updater, as systemd prints it; `service`/`timer` override single properties.
function updateUnits({ service = {}, timer = {} } = {}) {
  const block = (fields) => Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n');
  return `${block({ Id: 'ai-quota-dashboard-update.service', LoadState: 'loaded', ActiveState: 'inactive', Result: 'success',
    ExecMainExitTimestamp: 'Thu 2026-10-29 19:45:49 +03', ExecMainStatus: '0', ...service })}\n\n${block({
    Id: 'ai-quota-dashboard-update.timer', LoadState: 'loaded', ActiveState: 'active', NextElapseUSecRealtime: 'Thu 2026-10-29 20:00:48 +03',
    LastTriggerUSec: 'Thu 2026-10-29 19:45:48 +03', Result: 'success', ...timer })}\n`;
}

test('reads the auto-update timer read-only, with one systemctl show call', async (t) => {
  const options = await fixture(t);
  const calls = [];
  const read = async (raw) => {
    calls.length = 0;
    const result = await createWorkspaceMonitor({ ...options, run: async (file, args) => {
      calls.push([file, ...args]);
      return file === 'systemctl' && args.includes('ai-quota-dashboard-update.service') ? raw : null;
    } })();
    // The history's fields are covered by the unreachable tests below.
    const { unreachableSince, lastOkAt, unreachableForMs, unreachableWarning, ...status } = result.autoUpdate;
    return status;
  };
  const lastRunAt = Date.parse('2026-10-29T19:45:49+03:00'), nextRunAt = Date.parse('2026-10-29T20:00:48+03:00');

  assert.deepEqual(await read(updateUnits()), { state: 'ok', timerActive: true, lastRunAt, lastExitStatus: 0, nextRunAt });
  const updaterCalls = calls.filter((c) => c.some((a) => a.includes('ai-quota-dashboard-update')));
  assert.deepEqual(updaterCalls, [['systemctl', '--user', 'show', 'ai-quota-dashboard-update.service', 'ai-quota-dashboard-update.timer',
    '--property=Id,LoadState,ActiveState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp,LastTriggerUSec,NextElapseUSecRealtime', '--no-pager']]);
  // Nothing here controls a unit, reads the journal, or runs git.
  assert.ok(!calls.some(([file, ...args]) => file === 'journalctl' || file === 'git'
    || (file === 'systemctl' && args.some((a) => ['start', 'stop', 'restart', 'enable', 'disable', 'reset-failed'].includes(a)))));

  assert.deepEqual(await read(updateUnits({ service: { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1' } })),
    { state: 'failed', timerActive: true, lastRunAt, lastExitStatus: 1, nextRunAt });
  // A unit that reset its failed state still reports a non-zero exit.
  assert.equal((await read(updateUnits({ service: { ExecMainStatus: '1' } }))).state, 'failed');
  assert.deepEqual(await read(updateUnits({ service: { ActiveState: 'activating' } })),
    { state: 'running', timerActive: true, lastRunAt, lastExitStatus: 0, nextRunAt });
  assert.deepEqual(await read(updateUnits({ service: { ExecMainExitTimestamp: '' }, timer: { LastTriggerUSec: '', NextElapseUSecRealtime: '' } })),
    { state: 'never-run', timerActive: true, lastRunAt: null, lastExitStatus: null, nextRunAt: null });
  // The first run since boot is in progress: its start time is the only reading.
  assert.deepEqual(await read(updateUnits({ service: { ActiveState: 'activating', ExecMainExitTimestamp: '' } })),
    { state: 'running', timerActive: true, lastRunAt: Date.parse('2026-10-29T19:45:48+03:00'), lastExitStatus: null, nextRunAt });
  assert.deepEqual(await read(updateUnits({ timer: { ActiveState: 'inactive', NextElapseUSecRealtime: '' } })),
    { state: 'ok', timerActive: false, lastRunAt, lastExitStatus: 0, nextRunAt: null });
  const missing = { state: 'not-installed', timerActive: null, lastRunAt: null, lastExitStatus: null, nextRunAt: null };
  assert.deepEqual(await read(updateUnits({ service: { LoadState: 'not-found', ExecMainExitTimestamp: '' }, timer: { LoadState: 'not-found', NextElapseUSecRealtime: '', LastTriggerUSec: '' } })), missing);
  const unknown = { state: 'unknown', timerActive: null, lastRunAt: null, lastExitStatus: null, nextRunAt: null };
  assert.deepEqual(await read(null), unknown);
  assert.deepEqual(await read(updateUnits({ service: { LoadState: 'masked' } })), unknown);
});

test('systemctl runs in UTC, so a local zone name such as CET never hides a timestamp', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'quota-command-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['systemctl', 'other']) {
    await writeFile(path.join(dir, name), '#!/bin/sh\nprintf %s "$TZ"\n');
    await chmod(path.join(dir, name), 0o755);
  }
  const saved = process.env.TZ;
  process.env.TZ = 'CET';
  t.after(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; });
  assert.equal(await command(path.join(dir, 'systemctl'), []), 'UTC');
  assert.equal(await command(path.join(dir, 'other'), []), 'CET'); // other commands keep the local zone
  // What systemctl then prints parses into the same instant.
  const options = await fixture(t);
  const raw = updateUnits({ service: { ExecMainExitTimestamp: 'Thu 2026-10-29 16:45:49 UTC' }, timer: { NextElapseUSecRealtime: 'Thu 2026-10-29 17:00:48 UTC' } });
  const { autoUpdate } = await createWorkspaceMonitor({ ...options, run: async (file, args) => file === 'systemctl' && args.includes('ai-quota-dashboard-update.service') ? raw : null })();
  assert.equal(autoUpdate.state, 'ok');
  assert.equal(autoUpdate.lastRunAt, Date.parse('2026-10-29T19:45:49+03:00'));
  assert.equal(autoUpdate.nextRunAt, Date.parse('2026-10-29T20:00:48+03:00'));
});

// What update.sh writes to the journal for a run, as `journalctl -o cat` prints it.
const FETCH_REFUSAL = [
  'Starting ai-quota-dashboard-update.service - Fast-forward the AI quota dashboard from origin/main...',
  "fatal: unable to access 'https://github.com/omertekin2002/ai-quota-dashboard.git/': Could not resolve host: github.com",
  'ai-quota-dashboard-update: refusing: git fetch origin main failed or timed out after 60s',
  'ai-quota-dashboard-update.service: Main process exited, code=exited, status=1/FAILURE',
  "ai-quota-dashboard-update.service: Failed with result 'exit-code'.",
].join('\n');
const LOCAL_CHANGES = [
  'ai-quota-dashboard-update: refusing: /home/user/ai-quota-dashboard has local changes:',
  ' M index.html',
  'ai-quota-dashboard-update.service: Main process exited, code=exited, status=1/FAILURE',
].join('\n');

test('a failed run whose journal shows only the fetch refusal is unreachable, read from the journal once per run', async (t) => {
  const options = await fixture(t);
  let units = updateUnits({ service: { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1', ExecMainStartTimestamp: 'Thu 2026-10-29 19:44:48 +03' } });
  let journal = FETCH_REFUSAL;
  const journalCalls = [];
  let time = Date.parse('2026-10-29T19:46:00+03:00');
  const monitor = createWorkspaceMonitor({ ...options, now: () => time, run: async (file, args) => {
    if (file === 'journalctl') { journalCalls.push(args); return journal; }
    return file === 'systemctl' && args.includes('ai-quota-dashboard-update.service') ? units : null;
  } });
  const first = (await monitor()).autoUpdate;
  assert.equal(first.state, 'unreachable');
  assert.equal(first.lastExitStatus, 1);
  assert.equal(first.unreachableSince, Date.parse('2026-10-29T19:45:49+03:00'));
  assert.equal(first.unreachableWarning, false);
  // Only this run's lines, bounded, read-only.
  assert.deepEqual(journalCalls, [['--user', '-u', 'ai-quota-dashboard-update.service',
    `--since=@${Date.parse('2026-10-29T19:44:48+03:00') / 1000}`, `--until=@${Date.parse('2026-10-29T19:45:49+03:00') / 1000 + 1}`,
    '-o', 'cat', '-n', '20', '--no-pager']]);
  // The next 30-second polls of the same run don't read the journal again.
  for (let i = 0; i < 3; i++) {
    time += 30_000;
    assert.equal((await monitor(true)).autoUpdate.state, 'unreachable');
  }
  assert.equal(journalCalls.length, 1);
  // The next run failed for a different reason: its own journal is read once, and it is a real failure.
  units = units.replace('19:45:49', '20:00:49').replace('19:44:48', '20:00:48');
  journal = LOCAL_CHANGES;
  time += 30_000;
  assert.equal((await monitor(true)).autoUpdate.state, 'failed');
  time += 30_000;
  assert.equal((await monitor(true)).autoUpdate.state, 'failed');
  assert.equal(journalCalls.length, 2);
});

test('a failed run stays failed when its journal shows another refusal, or cannot be read', async (t) => {
  const options = await fixture(t);
  const failed = updateUnits({ service: { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1', ExecMainStartTimestamp: 'Thu 2026-10-29 19:44:48 +03' } });
  const read = async (journal, units = failed) => {
    const calls = [];
    const result = await createWorkspaceMonitor({ ...options, run: async (file, args) => {
      calls.push(file);
      if (file === 'journalctl') return journal;
      return file === 'systemctl' && args.includes('ai-quota-dashboard-update.service') ? units : null;
    } })();
    return { state: result.autoUpdate.state, journal: calls.filter((f) => f === 'journalctl').length };
  };
  assert.deepEqual(await read(FETCH_REFUSAL), { state: 'unreachable', journal: 1 });
  assert.deepEqual(await read(LOCAL_CHANGES), { state: 'failed', journal: 1 });
  for (const refusal of ['/home/user/ai-quota-dashboard is not on a branch (detached HEAD)', "/home/user/ai-quota-dashboard is on branch 'dev', not 'main'",
    "local main (abc1234) has commits origin/main (def5678) doesn't; can't fast-forward"]) {
    assert.deepEqual(await read(`ai-quota-dashboard-update: refusing: ${refusal}`), { state: 'failed', journal: 1 }, refusal);
  }
  // A failed restart prints no refusal at all.
  assert.deepEqual(await read('ai-quota-dashboard-update: fast-forwarded abc1234 → def5678\nFailed to restart ai-quota-dashboard.service: Unit not found.'), { state: 'failed', journal: 1 });
  // journalctl failed, or found nothing.
  assert.deepEqual(await read(null), { state: 'failed', journal: 1 });
  assert.deepEqual(await read('-- No entries --'), { state: 'failed', journal: 1 });
  // The fetch refusal quoted inside another refusal's output is not a line of its own.
  assert.deepEqual(await read(`${LOCAL_CHANGES}\n M notes: ai-quota-dashboard-update: refusing: git fetch origin main failed or timed out after 60s`), { state: 'failed', journal: 1 });
  // Without a start time there is no bounded journal read, so it stays a failure.
  assert.deepEqual(await read(FETCH_REFUSAL, updateUnits({ service: { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1' } })), { state: 'failed', journal: 0 });
  // ok, running, never-run and not-installed readings never read the journal.
  const start = { ExecMainStartTimestamp: 'Thu 2026-10-29 19:44:48 +03' };
  for (const service of [{ ...start }, { ...start, ActiveState: 'activating' }, { ...start, ExecMainExitTimestamp: '' }, { LoadState: 'not-found', ExecMainExitTimestamp: '' }]) {
    assert.equal((await read(FETCH_REFUSAL, updateUnits({ service }))).journal, 0, JSON.stringify(service));
  }
});

test('readFeatures: everything is on unless switched off, and WORKSPACE_SERVICES picks the services', () => {
  assert.deepEqual(readFeatures({}), { agentPipeline: true, t7Backup: true, services: null });
  for (const off of ['off', 'OFF', ' off ', '0', 'false', 'no']) assert.equal(readFeatures({ AGENT_PIPELINE: off }).agentPipeline, false, off);
  for (const on of ['on', '1', 'true', 'yes', '']) assert.equal(readFeatures({ AGENT_PIPELINE: on }).agentPipeline, true, on);
  assert.equal(readFeatures({ T7_BACKUP: 'off' }).t7Backup, false);
  assert.deepEqual(readFeatures({ WORKSPACE_SERVICES: ' Tailscale , t3code.service,' }).services, ['tailscale', 't3code.service']);
  assert.deepEqual(readFeatures({ WORKSPACE_SERVICES: 'None' }).services, []);
  assert.equal(readFeatures({ WORKSPACE_SERVICES: ' ' }).services, null);
  assert.deepEqual(monitoredServices(['tailscale', 't3code.service', 'nope']).map((s) => s.name), ['T3 Code', 'Tailscale']);
  assert.equal(monitoredServices(null).length, 5);
  assert.deepEqual(monitoredServices([]), []);
});

test('a machine without the agent pipeline, the T7 drive or some services leaves them out and never probes them', async (t) => {
  const options = await fixture(t);
  const ran = [], fetched = [];
  const run = async (file, args) => { ran.push([file, ...args].join(' ')); return null; };
  const fetchImpl = async (url) => { fetched.push(String(url)); return new Response('{}', { status: 503 }); };
  const result = await createWorkspaceMonitor({ ...options, run, fetchImpl, services: ['tailscale'], agentPipeline: false, t7Backup: false })();
  assert.deepEqual(result.services.map((s) => s.name), ['Tailscale']);
  assert.deepEqual(result.diagnostics.healthChecks, []);
  assert.deepEqual(result.diagnostics.disks.map((d) => d.name), ['Internal SSD']);
  assert.equal(result.diagnostics.backup, null);
  assert.equal('agentWorkflow' in result.diagnostics, false);
  assert.ok(Array.isArray(result.history.events));
  assert.deepEqual(fetched, [], 'no HTTP checks and no ngrok agent lookup');
  assert.ok(!ran.some((c) => /t7-backup|agent-pump|cliproxyapi|ngrok|t3code|net-watchdog/.test(c)), ran.join('\n'));
  assert.ok(ran.some((c) => c.startsWith('systemctl show tailscaled.service ')), ran.join('\n'));
  assert.ok(!ran.some((c) => c.startsWith('systemctl --user show --property=')), 'no user unit to show, so no bare systemctl show');

  // The defaults are unchanged: every service, its checks, the T7 drive and backup, and the agent workflow.
  ran.length = 0; fetched.length = 0;
  const all = await createWorkspaceMonitor({ ...options, run, fetchImpl })();
  assert.equal(all.services.length, 5);
  assert.deepEqual(all.diagnostics.healthChecks.map((c) => c.id), ['t3-local', 't3-tailnet', 'cli-health', 'proxy-health', 'ngrok-public']);
  assert.deepEqual(all.diagnostics.disks.map((d) => d.name), ['Internal SSD', 'T7 drive']);
  assert.ok(all.diagnostics.backup && all.diagnostics.agentWorkflow);
  assert.ok(fetched.includes('http://127.0.0.1:4040/api/tunnels'));
});
