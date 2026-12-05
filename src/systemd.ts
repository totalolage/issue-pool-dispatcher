import { homedir } from "node:os";
import type { PoolConfig } from "./types";

export interface SystemdUnits {
  readonly serviceFileName: string;
  readonly timerFileName: string;
  readonly serviceContent: string;
  readonly timerContent: string;
}

function toSystemdHomePath(absPath: string): string {
  const home = homedir();
  if (absPath === home) return "%h";
  if (absPath.startsWith(`${home}/`)) return `%h/${absPath.slice(home.length + 1)}`;
  return absPath;
}

export function renderSystemdUnits(
  config: PoolConfig,
  options: {
    readonly projectRoot: string;
    readonly configPath?: string | undefined;
    readonly execBin?: string | undefined;
  },
): SystemdUnits {
  const serviceName =
    config.systemd?.serviceName ??
    `${config.repo.split("/")[1]?.toLowerCase() ?? "repo"}-issue-pool`;
  const description = config.systemd?.description ?? `Run issue-pool dispatcher for ${config.repo}`;
  const onCalendar = config.systemd?.onCalendar ?? "*-*-* *:00/5:00";
  const timeoutStartSec = config.systemd?.timeoutStartSec ?? "10min";
  const configPath = options.configPath ?? config.systemd?.configPath ?? "issue-pool.config.ts";
  const projectSpec = toSystemdHomePath(options.projectRoot);
  const execBin = options.execBin ?? "%h/.bun/bin/bun x issue-pool";
  const extraPath = config.systemd?.extraPath ?? [];
  const pathEntries = [
    "%h/.local/bin",
    ...extraPath,
    "%h/.bun/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const uniquePath = [...new Set(pathEntries)].join(":");

  const serviceContent = [
    "[Unit]",
    `Description=${description}`,
    "",
    "[Service]",
    "Type=oneshot",
    `WorkingDirectory=${projectSpec}`,
    `Environment=PATH=${uniquePath}`,
    `StateDirectory=${serviceName}`,
    "UMask=0077",
    `ExecStart=/usr/bin/flock -n %S/${serviceName}/pass.lock ${execBin} run --apply --config ${configPath} --state %S/${serviceName}/pool.sqlite --project ${projectSpec}`,
    `TimeoutStartSec=${timeoutStartSec}`,
    "",
  ].join("\n");

  const timerContent = [
    "[Unit]",
    `Description=Schedule ${serviceName}`,
    "",
    "[Timer]",
    `OnCalendar=${onCalendar}`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  return {
    serviceFileName: `${serviceName}.service`,
    timerFileName: `${serviceName}.timer`,
    serviceContent,
    timerContent,
  };
}
