import type { ProcessSupervisor } from "./supervisor.ts";

export interface Listener {
  pid: number;
  name: string;
  port: number;
}

/** Only include sockets reachable via loopback. A wildcard can be IPv4 or IPv6. */
export function parseListeners(output: string): Listener[] {
  const listeners: Listener[] = [];
  let pid = 0;
  let name = "";
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      name = "";
    } else if (line.startsWith("c")) {
      name = line.slice(1, 129);
    } else if (line.startsWith("n") && pid && name) {
      const match = /^n(?:\*|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)$/.exec(line);
      if (match) listeners.push({ pid, name, port: Number(match[1]) });
    }
  }
  return listeners;
}

export async function listenersFor(processes: ProcessSupervisor, pids: number[]): Promise<Listener[]> {
  if (!pids.length) return [];
  const result = await processes.run({
    command: "/usr/sbin/lsof",
    args: ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-Fpcn"],
    timeoutMs: 3000,
    label: "local TCP listeners",
  });
  if (result.code === 1 && !result.stderr && !result.stdout) return [];
  if (result.code !== 0) throw new Error(`lsof failed (${result.code ?? result.signal}): ${result.stderr.trim()}`);
  return parseListeners(result.stdout);
}
