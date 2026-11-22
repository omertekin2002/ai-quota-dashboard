// Parts of the dashboard a machine can switch off with environment variables. Everything is on by default, which is
// how hp-laptop runs it. Another machine, such as a WSL install with no agent pipeline or T7 drive, switches off what
// it doesn't have, so the page doesn't report those parts as missing. See "Running on WSL" in the README.
//
//   AGENT_PIPELINE=off      no Agent pipeline panel, Needs you tile, Plans per day or Agentctl & build-workflow card;
//                           agentctl is never run.
//   T7_BACKUP=off           no T7 drive or T7 backup in Storage & backup.
//   WORKSPACE_SERVICES=...  the services to monitor, by name or unit, comma-separated (e.g. "Tailscale"), or "none".
//                           Unset means all of them. Each service's HTTP checks are run only when it is monitored.

const OFF = /^(0|off|false|no)$/i;

export function readFeatures(env = process.env) {
  const on = (name) => !OFF.test(String(env[name] ?? '').trim());
  const services = String(env.WORKSPACE_SERVICES ?? '').trim();
  return {
    agentPipeline: on('AGENT_PIPELINE'),
    t7Backup: on('T7_BACKUP'),
    services: !services ? null : /^none$/i.test(services) ? [] : services.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}
