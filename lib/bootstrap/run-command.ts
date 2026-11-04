import { spawn } from 'node:child_process';

export interface RunCommandOpts {
  /** Child-only working directory; the controller's process cwd is never changed. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  redact?: RegExp[];
}

export class CommandFailed extends Error {
  readonly exitCode: number;
  constructor(
    message: string,
    exitCode: number,
  ) {
    super(message);
    this.name = 'CommandFailed';
    this.exitCode = exitCode;
  }
}

function applyRedact(text: string, redact: RegExp[] | undefined): string {
  if (!redact) return text;
  return redact.reduce((acc, pattern) => acc.replace(pattern, '[redacted]'), text);
}

/** Checked subprocess execution. Throws redacted `CommandFailed` on nonzero exit. */
export function runCommand(cmd: string, args: string[], opts: RunCommandOpts): Promise<{ stdout: string; exitCode: number }> {
  const { cwd, env, timeoutMs = 300_000, maxOutputBytes = 10 * 1024 * 1024, redact } = opts;
  const childEnv = env ? { ...process.env, ...env } : process.env;
  const secrets = Object.entries(childEnv).filter(([key, value]) => /AWS_ACCESS_KEY_ID|SECRET|TOKEN|PASSWORD/i.test(key) && value && value.length >= 4)
    .map(([, value]) => value!);
  const safe = (text: string) => applyRedact(secrets.reduce((result, secret) => result.split(secret).join('[redacted]'), text), redact);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    return Promise.reject(new CommandFailed('invalid subprocess timeout or output capacity', -1));
  }
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { ...(cwd !== undefined ? { cwd } : {}), env: childEnv, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new CommandFailed(safe(`spawn ${cmd} failed: ${error instanceof Error ? error.message : error}`), -1));
      return;
    }
    const output: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    let reason: string | undefined;
    let finished = false;
    let forceKill: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
      }
    };
    const terminate = (message: string) => {
      if (reason || finished) return;
      reason = message;
      kill('SIGTERM');
      forceKill = setTimeout(() => kill('SIGKILL'), 250);
      forceKill.unref();
    };
    const timer = setTimeout(() => terminate(`${cmd} timed out after ${timeoutMs}ms`), timeoutMs);
    timer.unref();
    const cleanup = () => { clearTimeout(timer); if (forceKill) clearTimeout(forceKill); };
    for (const stream of ['stdout', 'stderr'] as const) child[stream]!.on('data', (chunk: Buffer) => {
      if (reason || finished) return;
      sizes[stream] += chunk.length;
      if (sizes[stream] > maxOutputBytes) terminate(`${cmd} ${stream} output exceeded ${maxOutputBytes} bytes`);
      else output[stream].push(chunk);
    });
    child.on('error', (error) => {
      if (finished) return;
      finished = true; cleanup();
      reject(new CommandFailed(safe(`spawn ${cmd} failed: ${error.message}`), -1));
    });
    child.on('close', (code, signal) => {
      if (finished) return;
      finished = true; cleanup();
      const exitCode = code ?? -1;
      if (!reason && exitCode === 0) {
        resolve({ stdout: Buffer.concat(output.stdout).toString('utf8'), exitCode });
      } else {
        reject(new CommandFailed(safe(`${reason ?? (signal ? `${cmd} terminated by signal ${signal}` : `${cmd} exited with exit code ${exitCode}`)}\n${Buffer.concat(output.stderr).toString('utf8')}`), exitCode));
      }
    });
  });
}
