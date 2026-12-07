import { homedir } from "node:os";
import type { Spec } from "./specs.ts";

/** A spec's `env` value may start with `~` and name the host's variables as `${NAME}`, so a spec file holds no machine's own paths.
 * Both read the host's environment, before the spec's own values apply; an unset variable is left as written. */
export const expandEnv = (value: string): string =>
  value.replace(/^~(?=\/|$)/, homedir()).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => process.env[name] ?? whole);

/** The agent sees the host's environment, the spec's extra `env`, then the host's FOR_AGENT_PROTOCOL_* values; no other FOR_AGENT_PROTOCOL_* leaks in. */
export function launchEnv(spec: Spec, host: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  for (const [key, value] of Object.entries(spec.env ?? {})) env[key] = expandEnv(value);
  for (const key of Object.keys(env)) if (key.startsWith("FOR_AGENT_PROTOCOL_")) delete env[key];
  return Object.assign(env, host);
}

export interface LineProcess { write(line: string): void; stop(): Promise<void>; readonly pid: number }

export function spawnLines(argv: string[], cwd: string, env: Record<string, string>, onLine: (line: string) => void,
  onExit: (code: number | null, stderr: string) => void): LineProcess {
  const proc = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  const drainErr = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
  })();
  const drainOut = (async () => {
    const decoder = new TextDecoder();
    let tail = "";
    for await (const chunk of proc.stdout) {
      const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
      tail = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    }
    if (tail.trim()) onLine(tail);
  })();
  const closed = (async () => {
    const code = await proc.exited;
    await Promise.race([Promise.all([drainOut, drainErr]), Bun.sleep(1000)]);
    onExit(code, stderr.trim());
  })();
  let stopping: Promise<void> | undefined;
  return {
    pid: proc.pid,
    write(line) { proc.stdin.write(line); proc.stdin.flush(); },
    stop() {
      stopping ??= (async () => {
        try { await proc.stdin.end(); } catch { /* already closed */ }
        const timer = setTimeout(() => proc.kill("SIGKILL"), 3000);
        await closed;
        clearTimeout(timer);
      })();
      return stopping;
    },
  };
}
