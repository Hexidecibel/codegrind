# shellcheck shell=bash
# =============================================================================
# codegrind — the EXECUTION facts about each language
# =============================================================================
# Sourced, never executed. `source "$(dirname "$0")/lib/languages.sh"`.
#
# This file is the single source of truth for everything docker needs to know
# about a language: which image runs it, what the source file must be called
# inside the container, the command that starts the harness, and the resource
# and time budgets that box it in.
#
# WHY BASH AND NOT TYPESCRIPT. `src/shared/languages.ts` is shared with the
# BROWSER. It deliberately carries only presentation and authoring facts —
# display name, Monaco grammar id, fence, extension, indent width — because the
# client has no business knowing an image tag, and because two files that both
# claim to own the run command will eventually disagree. Bash is what actually
# invokes `docker run`, so bash owns the docker facts. If you find yourself
# adding an image name to languages.ts, or an indent width here, you are putting
# it in the wrong file.
#
# The clearest example of why these facts cannot live in a UI module:
# CG_SRCNAME[java] is `Solution.java` because javac requires the filename to
# match the public class it declares. That is a compiler constraint, not a
# preference, and it has no meaning at all in a code editor.
#
# STATUS: javascript, python and go are wired up end to end. The java row is a
# real set of values, not placeholders — but nothing builds or runs it yet,
# because `test-harness/java/` does not exist. `cg_buildable_languages` is what
# keeps that honest: it reports what is on disk rather than what is in this
# table, so bin/build-runner-image cannot fail on a language that has not been
# written yet.
#
# The python row's numbers were measured, not guessed: 29 000 recursion frames
# complete inside `--memory=256m` (the harness reserves a 64 MB thread stack so
# a legitimate deep DFS is not killed at CPython's default depth of 1000), and
# 31 000 returns a clean RecursionError rather than a segfault. Raising the
# memory cap would not raise the depth — sys.setrecursionlimit is the binding
# constraint, and it lives in the harness.
#
# GO IS THE FIRST COMPILED LANGUAGE, and it is what introduced CG_TMPFS below.
# Its numbers were measured too: a warm `go build` of runner.go + solution.go +
# shim.go is ~0.1s and a cold one ~3s, against a 10s compile budget inside the
# harness; the 30s outer cap is what has to stay strictly above compile + run.

# The order the rest of the tooling iterates in. Matches LANGUAGES in
# src/shared/languages.ts — the two lists are the same set, deliberately, so a
# language that exists to the app also exists to the build.
CG_LANGUAGES=(javascript python go java)

# --- image ---------------------------------------------------------------
# One image per language, tagged with the language so `docker images` reads as
# an inventory. The tag is also what bin/reap-runners used to filter on, which
# is exactly the bug it no longer has: `--filter ancestor=<tag>` resolves the
# tag to an image ID at query time, so the first rebuild made every already
# running container invisible to the reaper. Containers now carry the label
# `codegrind.runner=1` (see CG_LABEL) and the reaper filters on that instead.
declare -A CG_IMAGE=(
  [javascript]=codegrind-runner-javascript:latest
  [python]=codegrind-runner-python:latest
  [go]=codegrind-runner-go:latest
  [java]=codegrind-runner-java:latest
)

# --- source filename inside the container ---------------------------------
# bin/run-submission copies the caller's file to this name under /work. The host
# filename is therefore irrelevant, which matters for java: the class is fixed
# to `Solution`, so the file MUST be `Solution.java` or javac refuses to compile
# it — a constraint the caller cannot be trusted to remember.
declare -A CG_SRCNAME=(
  [javascript]=solution.mjs
  [python]=solution.py
  [go]=solution.go
  [java]=Solution.java
)

# --- the command that starts the harness ----------------------------------
# Word-split on spaces by the caller (`read -r -a`), so no element may contain a
# space. The harness receives two more arguments appended by run-submission:
# the /work path of the source and of tests.json.
declare -A CG_CMD=(
  [javascript]="node /app/runner.mjs"
  [python]="python3 /app/runner.py"
  [go]="/app/cgrun"
  [java]="java -XX:TieredStopAtLevel=1 -cp /app:/app/gson.jar Runner"
)

# --- resource budget ------------------------------------------------------
# Java is not on the JS profile and never will be: a JVM plus javac needs both
# more memory and more threads than a Node process that runs one function.
declare -A CG_MEMORY=(
  [javascript]=256m
  [python]=256m
  [go]=512m
  [java]=512m
)

declare -A CG_PIDS=(
  [javascript]=128
  [python]=128
  [go]=256
  [java]=256
)

# --- wall-clock cap, seconds ----------------------------------------------
# The OUTER cap, enforced by `timeout` around `docker run`. It must stay
# strictly above every budget the harness enforces for itself, or the container
# dies before it can print its structured partial results and the caller sees
# an opaque timeout instead of "3 of 8 passed, then this one hung".
#
# Java's 30 is the number bin/reap-runners' MAX_AGE is sized against.
declare -A CG_TIMEOUT=(
  [javascript]=12
  [python]=12
  [go]=30
  [java]=30
)

# --- the /tmp mount -------------------------------------------------------
# The value handed to `docker run --tmpfs`. Every container is `--read-only`, so
# /tmp is the only writable surface any of them get; what varies is whether that
# surface may be EXECUTED from.
#
# Docker mounts a --tmpfs `noexec` by default, and for an interpreted language
# that is exactly right — there is nothing to execute. A COMPILED language needs
# the opposite: `go build` writes a linked binary and then the driver runs it,
# and under noexec that is a permission-denied that looks nothing like a
# compiler problem. Java will need the same thing for javac's output.
#
# This is per-language rather than global on purpose: `exec` is a real
# relaxation, and the two languages that do not need it should not have it.
declare -A CG_TMPFS=(
  [javascript]=/tmp
  [python]=/tmp
  [go]=/tmp:exec
  [java]=/tmp:exec
)

# --- CPU share ------------------------------------------------------------
# Not per-language: one core is one core, and a submission that needs two is a
# submission with an infinite loop in it.
CG_CPUS=1

# --- the reaper's handle --------------------------------------------------
# Applied to every runner container by bin/run-submission and filtered on by
# bin/reap-runners. A label is attached to the CONTAINER, so unlike an image
# tag it survives a rebuild of the image the container was started from.
CG_LABEL="codegrind.runner=1"

# -----------------------------------------------------------------------------
# Helpers
# -----------------------------------------------------------------------------

# Run a built image's OWN conformance gate under the production sandbox flags.
# `$1` is the language; the image's output is passed through and its exit status
# is the verdict.
#
# The flags are the ones bin/run-submission passes, and that is load-bearing
# rather than tidy: a gate that ran with privileges the real thing does not have
# would be proving something else. The Go image's build-cache probe only fails
# under --read-only + USER nobody, which is the exact combination that produced
# the 24-hour trim bug (test-harness/go/Dockerfile tells that story).
#
# Three callers, one definition: bin/build-runner-image gates what it publishes,
# and bin/deploy + bin/setup use it to decide whether an image that ALREADY
# EXISTS is one they are willing to keep. Both of those used to accept any image
# whose tag was present, which is how a broken Go image survived every redeploy.
cg_selftest_image() {
  local lang="$1" cmd
  read -r -a cmd <<< "${CG_CMD[$lang]}"
  docker run --rm \
    --network none \
    --memory="${CG_MEMORY[$lang]}" \
    --cpus="${CG_CPUS}" \
    --pids-limit="${CG_PIDS[$lang]}" \
    --read-only \
    --tmpfs "${CG_TMPFS[$lang]}" \
    --cap-drop=ALL \
    --security-opt no-new-privileges \
    --label "${CG_LABEL}" \
    "${CG_IMAGE[$lang]}" "${cmd[@]}" --selftest
}

# --- hardened hosts -------------------------------------------------------
# On a host hardened by cush-tools/bin/harden-sudo this account is not in the
# `docker` group and plain `docker` is a shim that refuses. The only door to the
# daemon is the root helper below, via `sudo -n`. Everything that used to ask
# docker "is the image there / does it work" goes through cg_image_ok instead.
CG_RUN_HELPER=/usr/local/sbin/hexi-codegrind-run
cg_hardened() { [ -x "${CG_RUN_HELPER}" ]; }

# True if the runner image for $1 exists AND works. On a hardened host this runs
# a deliberately empty submission through the helper: an image that runs its
# harness answers with a JSON blob carrying a "phase" key (an error blob, since
# there is no solution), while a missing image or broken harness does not. That
# proves more than `docker image inspect` and needs no docker access. Elsewhere
# it is `docker image inspect` plus the image's own --selftest gate.
cg_image_ok() {
  local lang="$1"
  if cg_hardened; then
    local d out rc=1
    d="$(mktemp -d)" || return 1
    : > "${d}/solution"
    printf '%s' '{"functionName":"f","tests":[{"name":"probe","args":[],"expected":1}]}' > "${d}/tests.json"
    if out="$(sudo -n "${CG_RUN_HELPER}" "$lang" "${d}/solution" "${d}/tests.json" 2>/dev/null)" &&
       grep -q '"phase"' <<< "${out}"; then rc=0; fi
    rm -rf "${d}"
    return "${rc}"
  fi
  docker image inspect "${CG_IMAGE[$lang]}" >/dev/null 2>&1 && cg_selftest_image "$lang" >/dev/null 2>&1
}

# True if $1 appears in CG_LANGUAGES.
cg_is_language() {
  local want="$1" l
  for l in "${CG_LANGUAGES[@]}"; do
    [ "$l" = "$want" ] && return 0
  done
  return 1
}

# Exit 2 with a usable message unless $1 is a known language. Every entry point
# that takes a language from an argument calls this first — an unknown language
# must fail loudly here rather than expand to an empty image name and hand
# docker a nonsense command line.
cg_require_language() {
  if ! cg_is_language "${1:-}"; then
    printf 'unknown language: %s (known: %s)\n' "${1:-<empty>}" "${CG_LANGUAGES[*]}" >&2
    exit 2
  fi
}

# The languages that actually have a harness on disk, in CG_LANGUAGES order.
# `$1` is the repo root. This is the list bin/build-runner-image builds: the
# table above describes three languages, but only the ones with a Dockerfile
# can be built, and a missing directory is a phase that has not landed yet
# rather than an error.
cg_buildable_languages() {
  local repo="$1" l
  for l in "${CG_LANGUAGES[@]}"; do
    [ -f "${repo}/test-harness/${l}/Dockerfile" ] && printf '%s\n' "$l"
  done
}
