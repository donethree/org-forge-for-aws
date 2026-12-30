# Source in the Bash shell of a CodeBuild v0.2 post_build command; do not execute as a subprocess.
portal_export_producer_digest() {
  # Keep the fixed key in a positional parameter: caller variable attributes cannot alter it.
  # The test builtin compares literal strings even when the caller enables nocasematch.
  if [ "${1-}" = PortalBuild ]; then
    set -- ORG_FORGE_PORTAL_RELEASE_SHA256 "${@:2}"
  elif [ "${1-}" = PortalBindings ]; then
    set -- ORG_FORGE_PORTAL_BINDINGS_SHA256 "${@:2}"
  else
    return 1
  fi
  # Clear only an absent or plain scalar key, never dereference a nameref.
  case $(declare -p "$1" 2>/dev/null) in
    ''|'declare -- '*|'declare -x '*) ;;
    *) return 1 ;;
  esac
  unset -v "$1" 2>/dev/null || return 1
  # Bash 3 does not recognize this option; silence its diagnostic without changing shell state.
  if shopt -q localvar_inherit 2>/dev/null; then
    printf '%s\n' 'Portal producer requires localvar_inherit to be disabled' >&2
    return 1
  fi
  [[ ${CODEBUILD_BUILD_SUCCEEDING-} == 1 && $# -gt 1 ]] || return 1

  # Require writer success and exactly one lowercase SHA-256 line. Never echo writer output or errors.
  local digest='' 2>/dev/null || return 1
  digest=$(
    set -o pipefail || exit 1
    "${@:2}" 2>/dev/null | command node -e '
      const { readSync } = require("node:fs");
      // One extra byte detects overflow. Only a zero-byte read proves EOF.
      const bytes = Buffer.alloc(66);
      let size = 0;
      try {
        while (size < bytes.length) {
          const count = readSync(0, bytes, size, bytes.length - size);
          if (count === 0) break;
          size += count;
        }
      } catch {
        process.exit(1);
      }
      if (size !== 65 || bytes[64] !== 0x0a) process.exit(1);
      const digest = bytes.toString("latin1", 0, 64);
      if (/[^0-9a-f]/.test(digest)) process.exit(1);
      process.stdout.write(digest);
    ' 2>/dev/null
  ) || {
    printf '%s\n' 'Portal producer failed to return its artifact digest' >&2
    return 1
  }
  export "$1=$digest"
}
