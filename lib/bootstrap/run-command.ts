import { spawn } from 'node:child_process';

export interface RunCommandOpts {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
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
  const { env, timeoutMs = 300_000, redact } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: env ? { ...process.env, ...env } : process.env, timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      reject(new CommandFailed(applyRedact(`spawn ${cmd} failed: ${error.message}`, redact), -1));
    });
    child.on('close', (code) => {
      const exitCode = code ?? -1;
      if (exitCode === 0) {
        resolve({ stdout, exitCode });
      } else {
        reject(new CommandFailed(applyRedact(`${cmd} exited with exit code ${exitCode}\n${stderr}`, redact), exitCode));
      }
    });
  });
}
