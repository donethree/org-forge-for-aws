import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fragment = fileURLToPath(new URL('../scripts/portal-producer-export.sh', import.meta.url));
const release = 'ORG_FORGE_PORTAL_RELEASE_SHA256';
const bindings = 'ORG_FORGE_PORTAL_BINDINGS_SHA256';
const digest = '0123456789abcdef'.repeat(4);
const noExport = 'release=unset\nbindings=unset\nabsent absent\n';
const redactedFailure = 'Portal producer failed to return its artifact digest\n';

type WriterFixture = { trailing?: string; delayMs?: number; readErrorAfterPrefix?: boolean };

function run(action: string, stdout: string | Buffer, status = 0, buildSucceeding = '1', callerSetup = '', probeWriter = false, fixture: WriterFixture = {}) {
  const writer = `
    // A producer can exit successfully even after its stdout reader has gone away.
    process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
    process.stdout.write(Buffer.from(process.argv[1], 'hex'));
    process.exitCode = Number(process.argv[2]);
    if (Number(process.argv[4])) {
      setTimeout(() => process.stdout.write(Buffer.from(process.argv[3], 'hex')), Number(process.argv[4]));
    }
  `;
  const readErrorHook = `
    import fs from 'node:fs';
    const read = fs.readSync;
    let received = 0;
    fs.readSync = (fd, ...args) => {
      if (fd === 0 && received === 65) throw new Error('private read error');
      const count = read(fd, ...args);
      if (fd === 0) received += count;
      return count;
    };
  `;
  const child = spawnSync('bash', ['--noprofile', '--norc', '-c', `
    source "$1" || exit 99
    shift
    record_writer() { printf 'writer invoked\n' >&3; "$@"; }
    org_forge_portal_release_sha256=untouched
    org_forge_portal_bindings_sha256=untouched
    ${callerSetup}
    before=$(set +o; shopt -p; :)
    portal_export_producer_digest "$1" ${probeWriter ? 'record_writer ' : ''}"\${@:2}" 3>&1
    status=$?
    after=$(set +o; shopt -p; :)
    [ "$before" = "$after" ] || exit 98
    [ "$org_forge_portal_release_sha256" = untouched ] && [ "$org_forge_portal_bindings_sha256" = untouched ] || exit 97
    printf 'release=%s\nbindings=%s\n' "\${${release}-unset}" "\${${bindings}-unset}"
    # A child can see exported values, not merely variables local to this shell.
    "$2" -e 'const e = process.env; console.log(e.${release} ?? "absent", e.${bindings} ?? "absent")'
    exit "$status"
  `, 'fixture', fragment, action, process.execPath, '-e', writer, '--', Buffer.from(stdout).toString('hex'), String(status),
    Buffer.from(fixture.trailing ?? '').toString('hex'), String(fixture.delayMs ?? 0)], {
    encoding: 'utf8', env: { ...process.env, BASH_ENV: '', BASHOPTS: undefined, SHELLOPTS: undefined,
      NODE_OPTIONS: fixture.readErrorAfterPrefix ? `--import=data:text/javascript,${encodeURIComponent(readErrorHook)}` : undefined,
      CODEBUILD_BUILD_SUCCEEDING: buildSucceeding,
      [release]: action === 'PortalBuild' ? 'stale' : undefined,
      [bindings]: action === 'PortalBindings' ? 'stale' : undefined },
  });
  expect(child.error).toBeUndefined();
  return child;
}

describe('CodeBuild producer export shell fragment', () => {
  it.each(['PortalBuild', 'PortalBindings'])('exports only the fixed variable for %s in the caller shell', (action) => {
    const build = action === 'PortalBuild';
    const result = run(action, `${digest}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`release=${build ? digest : 'unset'}\nbindings=${build ? 'unset' : digest}\n${build ? `${digest} absent` : `absent ${digest}`}\n`);
    expect(result.stderr).toBe('');
  });

  it.each([
    ['failed writer even with digest-shaped stdout', `${digest}\n`, 5, '1'],
    ['previously failed build', `${digest}\n`, 0, '0'],
    ['missing build status', `${digest}\n`, 0, ''],
    ['empty stdout', '', 0, '1'],
    ['missing newline', digest, 0, '1'],
    ['extra blank line', `${digest}\n\n`, 0, '1'],
    ['uppercase digest', `${digest.toUpperCase()}\n`, 0, '1'],
    ['embedded NUL', `${digest}\0\n`, 0, '1'],
    ['high-bit byte that ASCII decoding could mask', Buffer.concat([Buffer.of(0xe1), Buffer.from(`${digest.slice(1)}\n`)]), 0, '1'],
    ['oversized binary stdout', Buffer.concat([Buffer.from(`${digest}\n`), Buffer.alloc(4096, 0xff)]), 0, '1'],
    ['private or shell-shaped noise', `${digest}\n$(printf private-binding)\n`, 0, '1'],
  ] as const)('leaves no stale or new export on %s', (_label, output, writerStatus, buildStatus) => {
    const result = run('PortalBindings', output, writerStatus, buildStatus);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).not.toContain('private-binding');
  });

  it('cannot use a readonly caller output in place of empty writer stdout', () => {
    const result = run('PortalBuild', '', 0, '1', `readonly output=$'${digest}\\n'`);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe(redactedFailure);
  });

  it('rejects trailing bytes after a valid prefix even with a timed-out Bash read', () => {
    const result = run('PortalBuild', `${digest}\n`, 0, '1', `
      readonly TMOUT=1
      if [ "\${BASH_VERSINFO[0]}" = 3 ]; then
        # Bash 3 drops partial data on timeout; model the newer Bash failure result.
        read() { builtin read -r output || return "$?"; output=$output$'\\n'; return 142; }
      fi
    `, false, { trailing: 'private trailing bytes', delayMs: 1600 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe(redactedFailure);
  });

  it('accepts a valid line after delayed clean EOF even with readonly TMOUT', () => {
    const result = run('PortalBuild', `${digest}\n`, 0, '1', 'readonly TMOUT=1', false, { delayMs: 1600 });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`release=${digest}\nbindings=unset\n${digest} absent\n`);
    expect(result.stderr).toBe('');
  });

  it('rejects a read error after receiving a complete valid prefix without logging it', () => {
    const result = run('PortalBindings', `${digest}\n`, 0, '1', '', false, { readErrorAfterPrefix: true });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe(redactedFailure);
  });

  it.each(['portalbuild', 'PORTALBINDINGS'])('rejects wrong-case action %s with nocasematch enabled', (action) => {
    const result = run(action, `${digest}\n`, 0, '1', 'shopt -s nocasematch');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe('');
  });

  it('rejects uppercase digest bytes with nocasematch enabled', () => {
    const result = run('PortalBindings', `${digest.toUpperCase()}\n`, 0, '1', 'shopt -s nocasematch');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe(redactedFailure);
  });

  it('exports valid lowercase bytes without changing enabled caller shell options', () => {
    const result = run('PortalBuild', `${digest}\n`, 0, '1', 'shopt -s nocasematch; set -uo pipefail');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`release=${digest}\nbindings=unset\n${digest} absent\n`);
    expect(result.stderr).toBe('');
  });

  it.each([
    ['PortalBuild', 'output', digest.toUpperCase()],
    ['PortalBindings', 'name', digest],
  ])('fails closed for %s before invoking the writer when localvar_inherit is enabled (%s)', (action, variable, writerDigest) => {
    const result = run(action, `${writerDigest}\n`, 0, '1', `
      if shopt -s localvar_inherit 2>/dev/null; then
        declare -l ${variable}=caller
      else
        # Bash 3 cannot reproduce attribute inheritance; exercise the same refusal branch.
        shopt() {
          if [ "$#" = 2 ] && [ "$1" = -q ] && [ "$2" = localvar_inherit ]; then return 0; fi
          builtin shopt "$@"
        }
      fi
    `, true);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(noExport);
    expect(result.stderr).toBe('Portal producer requires localvar_inherit to be disabled\n');
  });

  it('does not run the writer or print shell errors when the fixed export cannot safely be cleared', () => {
    const result = run('PortalBuild', `${digest}\n`, 0, '1', `readonly ${release}`, true);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('release=stale\nbindings=unset\nstale absent\n');
    expect(result.stderr).toBe('');
  });
});
