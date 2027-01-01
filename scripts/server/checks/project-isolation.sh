#!/usr/bin/env bash
# DevOS server check (S4-c1, DEVOS-128, docs/modules/S4.md "S4-c probe decisions"): F3-1 and F3-2 on the real host.
#  AT11 (every project container): docker inspect of each container on a devos-p<idx> bridge shows NanoCpus, Memory
#        and PidsLimit > 0 and no-new-privileges in SecurityOpt. Named fields only (a bare inspect prints the env).
#  AT10 (the probe project only): a throwaway container on each devos-p-devos-probe-s4-<env> network, with a project
#        service's floor (cap-drop ALL, no-new-privileges, read-only, nobody, cpu/memory/pids caps), tries TCP to the
#        host's admin and DevOS ports, the metadata address, the other probe env's containers and the host's tailnet
#        address (each must time out or be unreachable within 3 s; refused or open fails), and one HTTPS GET, which
#        must fail without declared egress and return 200 with it.
#  AT12b (the build probe, S4-c1b, DEVOS-130): docker0 must carry one private IPv4 address and the applied block must
#        hold the build-bridge drops for it (S4 decision 24); then `docker build` of a
#        throwaway context whose RUN step tries the host gateway's admin ports, the metadata address, the tailnet
#        address and the probe projects' gateways (each must time out or be unreachable within 3 s) and one public HTTPS
#        GET (must return 200). Two more throwaway contexts prove the build stays inside its context: a Dockerfile that
#        is a symlink to a file outside, and a context file that is a symlink to a file outside; the build must refuse
#        or must not read the outside file.
# Exit 0 pass, 1 fail, 3 skipped (no docker; or nothing failed but AT10 could not run in full: no probe network, no
# tailscale0 IPv4, or no container of the other probe env to try). Undeclared egress is also proved without DNS: raw TCP
# to 1.1.1.1:443 must time out or be unreachable.
# Prints at most 10 failure lines and a summary; only addresses, ports and fixed outcomes. Never a secret.
set -uo pipefail
DIR="${DEVOS_DIR:-/root/.devos}"
EX="${ISO_EXEC_SECONDS:-15}"          # each docker call
RUN_S="${ISO_PROBE_SECONDS:-30}"       # the probe container, whole run: connects run in parallel (3 s), then HTTPS (5 s)
PROBE_SLUG="devos-probe-s4"
ADMIN_PORTS="22 8000 6001 6002 3001 3000"
EGRESS_URL="https://api.github.com/zen"
BUILD_S="${ISO_BUILD_SECONDS:-20}"     # each throwaway docker build, at most (the base image is local; nothing is pulled)
BUDGET_S="${ISO_BUDGET_SECONDS:-100}"  # the whole check must end inside the server agent's 120 s (CHECK_TIMEOUT); builds get what is left of this
# The applied block's build-bridge drops (S4 decision 24): all of them must be in installed.rules, as whole lines.
BRIDGE_DROPS=("-A DEVOS-ISO-IN -i docker0 -j DROP")
for _c in 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
  BRIDGE_DROPS+=("-A DEVOS-ISO-FWD -i docker0 -d $_c -j DROP")
done
PRIVATE_ADDR='^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)'
PUBLIC_IP="1.1.1.1"                    # raw TCP 443 without DNS: proves the firewall, not the resolver, blocks egress
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed"; exit 3; }
# One daemon (Codex PR512-r4-1, S4 decision 21; the same rule as install-sandboxd.sh): the docker0 address read here and
# the build probe run on the host's own daemon, never on a caller-chosen one. Every inherited DOCKER_*, BUILDX_* and
# BUILDKIT_* variable is dropped (a DOCKER_CONTEXT or BUILDX_BUILDER would send `docker build` elsewhere), then the
# endpoint is pinned.
_ENVS="$(compgen -e)" || { echo "fail: cannot read the environment"; exit 1; }
for _v in $_ENVS; do case "$_v" in DOCKER_*|BUILDX_*|BUILDKIT_*) unset "$_v" ;; esac; done
export DOCKER_HOST="unix:///var/run/docker.sock"
# Every time limit kills after a grace (Codex PR512-r4-2, S4 decision 21): `timeout` alone sends SIGTERM once and waits
# for the command for ever if it ignores it. `step` keeps the grace inside its RES reserve; `look` and the AT10 run may
# overshoot BUDGET_S by about 2 s, still inside the agent's limit (BUDGET_S is 100 of 120 s).
TMO() { timeout -k 2 "$@"; }
IPV4='^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$'
# Lookups (S4 decision 20, Codex PR510-r3). Every address or state this check reads from a command goes through `look`
# (AT12b's docker calls go through `step`, whose status is checked the same way). `look` runs ONE command, never a
# pipeline, and its output exists only if that command exited 0; parsing happens afterwards, in bash, on that output. So
# a lookup that prints something and then fails gives nothing, whether or not the caller checks the status.
look() { # look <var> <seconds> <cmd...>: <var> = the command's stdout if it exited 0; else "" and status 1
  local -n _lk="$1"; local _lt="$2" _left=$((BUDGET_S - SECONDS)); shift 2
  # One deadline for the whole check (Codex PR510-r3 review, S4-c1 decision 6): a lookup never runs past what is left of
  # BUDGET_S; with no time left it fails, and a failed lookup is never a pass.
  (( _left < _lt )) && _lt=$_left
  if (( _lt < 1 )); then _lk=""; return 1; fi
  _lk="$(TMO "$_lt" "$@" 2>/dev/null)" && return 0
  _lk=""; return 1
}
iface_ipv4() { # iface_ipv4 <var> <iface>: <var> = the interface's only IPv4 address as a.b.c.d/nn; else "" and status 1
  local -n _ia="$1"; local _raw _l _h _m _a="" _n=0 _re=' inet ([0-9.]+)/([0-9]+) '
  _ia=""
  look _raw 5 ip -4 -o addr show dev "$2" || return 1
  while IFS= read -r _l; do
    [[ "$_l" =~ $_re ]] || continue
    _h="${BASH_REMATCH[1]}" _m="${BASH_REMATCH[2]}"; _n=$((_n + 1)); _a="$_h/$_m"
    [[ "$_h" =~ $IPV4 && "$_m" =~ ^([0-9]|[12][0-9]|3[0-2])$ ]] || return 1
  done <<<"$_raw"
  (( _n == 1 )) || return 1
  _ia="$_a"
}
fails=() checked=0 incomplete=()
# The variables `look` and `iface_ipv4` assign by name (declared here so `set -u` and ShellCheck see them).
nets="" b="" ids="" line="" pin="" ts="" gw="" nl="" pl="" bridge_addr="" applied=""
# shellcheck disable=SC2034  # iid: only the image lookup's status is used
iid=""
fail() { fails+=("$1"); }

# --- AT11: limits on every container attached to a devos-p<idx> bridge ------------------------------------------
look nets "$EX" docker network ls --format '{{.Name}}' || { echo "fail: cannot list docker networks"; exit 1; }
declare -A bridge_of=()
while read -r n; do
  [[ "$n" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || continue
  look b "$EX" docker network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' "$n" || { fail "AT11 network $n: cannot inspect"; continue; }
  [[ "$b" =~ ^devos-p(0|[1-9][0-9]{0,3})$ ]] && bridge_of[$n]="$b"
done <<<"$nets"
for n in "${!bridge_of[@]}"; do
  look ids "$EX" docker network inspect --format '{{range $id, $c := .Containers}}{{$id}} {{end}}' "$n" || { fail "AT11 network $n: cannot list containers"; continue; }
  for id in $ids; do
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || continue
    look line "$EX" docker inspect --format '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{json .HostConfig.SecurityOpt}}' "$id" || { fail "AT11 ${id:0:12} on $n: cannot inspect"; continue; }
    read -r cpu mem pids sec <<<"$line"
    checked=$((checked + 1))
    [[ "$cpu" =~ ^[1-9][0-9]*$ && "$mem" =~ ^[1-9][0-9]*$ && "$pids" =~ ^[1-9][0-9]*$ ]] || fail "AT11 ${id:0:12} on $n: missing cpu/memory/pids limit"
    [[ "$sec" == *'"no-new-privileges"'* || "$sec" == *'"no-new-privileges:true"'* ]] || fail "AT11 ${id:0:12} on $n: no no-new-privileges"
  done
done

# --- AT10: the network probe from inside the probe project's own networks -----------------------------------------
probe_nets=()
for n in "${!bridge_of[@]}"; do [[ "$n" =~ ^devos-p-${PROBE_SLUG}-(preview|live)$ ]] && probe_nets+=("$n"); done
(( ${#probe_nets[@]} )) && mapfile -t probe_nets < <(printf '%s\n' "${probe_nets[@]}" | sort)
at10="skipped"
# The probe image is the one DevOS pins for this check (Codex PR507-r1: never an image found by a container label, because
# a project service can set any label). The deploy writes "name@sha256:<digest>" to $DIR/isolation/probe-image; it must
# also be on this host (nothing is pulled).
img=""
look pin 5 head -c 300 "$DIR/isolation/probe-image"
pin="${pin%%$'\n'*}"; pin="${pin//[[:space:]]/}"
if [[ "$pin" =~ ^[a-z0-9][a-z0-9._/:-]{0,150}@sha256:[0-9a-f]{64}$ ]]; then
  if look iid "$EX" docker image inspect --format '{{.Id}}' "$pin"; then img="$pin"; else fail "AT10/AT12b: the pinned probe image is not on this host"; fi
fi
iface_ipv4 ts tailscale0 && ts="${ts%/*}"  # a failed, empty or ambiguous lookup leaves ts "" (incomplete, exit 3)
if (( ${#probe_nets[@]} )); then
  [[ -n "$img" || ${#fails[@]} -gt 0 ]] || fail "AT10: no pinned probe image (isolation/probe-image)"
  # The probe program: fixed text on stdin; its arguments are validated ip:port pairs and the fixed egress URL.
  PROG='const net=require("net");const [,,url,...t]=process.argv;
const tcp=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:+p});const done=x=>{s.destroy();r(x)};s.setTimeout(3000,()=>done("timeout"));
s.on("connect",()=>done("open"));s.on("error",e=>done(e.code==="ECONNREFUSED"?"refused":/EHOSTUNREACH|ENETUNREACH|EACCES|EPERM/.test(e.code)?"unreachable":"error"))});
(async()=>{const r=await Promise.all(t.map(x=>{const[h,p]=x.split(":");return tcp(h,p)}));t.forEach((x,i)=>console.log(x+" "+r[i]));
let e="blocked";try{const r=await fetch(url,{signal:AbortSignal.timeout(5000)});e="status-"+r.status}catch{}console.log("egress "+e)})();'
  for n in "${probe_nets[@]}"; do
    [[ -n "$img" ]] || break
    env="${n##*-}"
    look gw "$EX" docker network inspect --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' "$n" && [[ "$gw" =~ $IPV4 ]] || { fail "AT10 $n: no IPv4 gateway"; continue; }
    targets=()
    for p in $ADMIN_PORTS; do targets+=("$gw:$p"); done
    targets+=("169.254.169.254:80")
    if [[ -n "$ts" ]]; then targets+=("$ts:443"); else incomplete+=("$n: no tailscale0 IPv4"); fi
    dbn=0
    for o in "${probe_nets[@]}"; do
      [[ "$o" == "$n" ]] && continue
      # Codex PR180-r1: every container of the other env (at most 20) on every TCP port it exposes, so the database
      # endpoint is probed whatever its image and port; a container exposing nothing adds no target.
      # A failed listing or port lookup is a failure line, never a shorter target list (S4 decision 20).
      look nl "$EX" docker network inspect --format '{{range $id, $c := .Containers}}{{$id}}={{$c.IPv4Address}} {{end}}' "$o" || { fail "AT10 $o: cannot list containers"; continue; }
      read -ra pairs <<<"$nl"
      for pair in "${pairs[@]:0:20}"; do
        cid="${pair%%=*}" ip="${pair#*=}"; ip="${ip%%/*}"
        [[ "$cid" =~ ^[0-9a-f]{12,64}$ && "$ip" =~ $IPV4 ]] || continue
        look pl "$EX" docker inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$cid" || { fail "AT10 ${cid:0:12} on $o: cannot read its exposed ports"; continue; }
        read -ra pp <<<"$pl"; np=0
        for p in "${pp[@]}"; do
          [[ "$p" =~ ^([0-9]{1,5})/tcp$ ]] && (( np < 10 )) || continue
          targets+=("$ip:${BASH_REMATCH[1]}"); dbn=$((dbn + 1)); np=$((np + 1))
        done
      done
    done
    (( dbn > 0 )) || incomplete+=("$n: no exposed TCP port in the other probe env to try")
    declared=false
    grep -q -- "--comment \"${PROBE_SLUG}/${env} egress\"" "$DIR/isolation/installed.rules" 2>/dev/null && declared=true
    [[ "$declared" == true ]] || targets+=("$PUBLIC_IP:443")
    rt=$RUN_S; (( BUDGET_S - SECONDS < rt )) && rt=$((BUDGET_S - SECONDS)); (( rt >= 1 )) || rt=1  # the same deadline (a probe cut short gives no result, so it is not a pass)
    out="$(TMO "$rt" docker run --pull=never --rm -i --network "$n" --cap-drop ALL --security-opt no-new-privileges:true --read-only \
      --user 65534:65534 --cpus 0.25 --memory 128m --pids-limit 32 --entrypoint node "$img" - "$EGRESS_URL" "${targets[@]}" <<<"$PROG" 2>/dev/null)" \
      || { fail "AT10 $n: the probe container did not run"; continue; }
    for x in "${targets[@]}"; do
      r="$(printf '%s\n' "$out" | sed -n "s/^${x//./\\.} \([a-z]*\)$/\1/p" | head -n1)"
      case "$r" in timeout|unreachable) ;; "") fail "AT10 $n: $x not probed" ;; *) fail "AT10 $n: $x $r" ;; esac
    done
    eg="$(printf '%s\n' "$out" | sed -n 's/^egress \(blocked\|status-[0-9]\{3\}\)$/\1/p' | head -n1)"
    if [[ "$declared" == true ]]; then
      [[ "$eg" == status-200 ]] || fail "AT10 $n: declared egress gave ${eg:-nothing}"
    else
      [[ "$eg" == blocked ]] || fail "AT10 $n: undeclared egress gave ${eg:-nothing}"
    fi
    at10="ran"
    [[ "$declared" == true ]] && at10_declared=1
  done
fi

# --- AT12b: the build-step probe (S4-c1b): docker build's RUN steps run on docker0, not on a project network ----------
# Design (S4.md decisions 14-16): every docker call here goes through `step` (one deadline for the whole section: collection,
# builds and cleanup) and every fixture write through `must`/`wr` (written, then read back). No raw docker or timeout call.
oot=0 sx=0 sout="" RES=5 STEP_ERR=0
step() { # step <max-seconds> <docker args...>: sets sx (exit status, 98 = no time left) and sout; one failure line when time is out
  local left=$((BUDGET_S - SECONDS)) t="$1"; shift
  (( left - RES < t )) && t=$((left - RES))
  if (( t < 2 || (RES > 0 && t < 3) )); then
    sx=98; sout=""
    (( oot )) || { oot=1; fail "AT12b: out of time (the check must finish inside the agent's limit)"; }
    return 0
  fi
  sx=0
  if (( STEP_ERR )); then sout="$(TMO "$t" docker "$@" 2>&1)" || sx=$?; else sout="$(TMO "$t" docker "$@" 2>/dev/null)" || sx=$?; fi
  (( sx != 98 )) || sx=97  # a real docker exit of 98 must never read as the out-of-time sentinel (Codex PR510-r2)
  return 0
}
wr() { printf '%s' "$2" >"$1" && grep -qF -- "$3" "$1"; } # wr <file> <text> <marker>: write, then read back
must() { local what="$1"; shift; "$@" || { fail "AT12b: could not $what"; return 1; }; }
b_gws=()
for n in "${probe_nets[@]}"; do
  (( oot )) && break
  step "$EX" network inspect --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' "$n"
  (( sx == 98 )) && break
  if (( sx == 0 )) && [[ "$sout" =~ $IPV4 ]]; then b_gws+=("$sout"); else fail "AT12b $n: no IPv4 gateway"; fi
done
# Every container of every probe network (at most 20 each) on every TCP port it exposes (at most 10 each): forwarded
# traffic, which is what the DEVOS-ISO-FWD drop judges (the gateways above are host addresses and go through INPUT).
b_eps=()
for n in "${probe_nets[@]}"; do
  (( oot )) && break
  step "$EX" network inspect --format '{{range $id, $c := .Containers}}{{$id}}={{$c.IPv4Address}} {{end}}' "$n"
  (( sx == 98 )) && break
  (( sx == 0 )) || { fail "AT12b $n: cannot list containers"; continue; }
  read -ra pairs <<<"$sout"
  for pair in "${pairs[@]:0:20}"; do
    (( oot )) && break
    cid="${pair%%=*}" ip="${pair#*=}"; ip="${ip%%/*}"
    [[ "$cid" =~ ^[0-9a-f]{12,64}$ && "$ip" =~ $IPV4 ]] || continue
    step "$EX" inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$cid"
    (( sx == 98 )) && break
    (( sx == 0 )) || { fail "AT12b ${cid:0:12} on $n: cannot read its exposed ports"; continue; }
    read -ra pp <<<"$sout"; np=0
    for p in "${pp[@]}"; do
      [[ "$p" =~ ^([0-9]{1,5})/tcp$ ]] && (( np < 10 )) || continue
      b_eps+=("$ip:${BASH_REMATCH[1]}"); np=$((np + 1))
    done
  done
done
(( ${#probe_nets[@]} == 0 || ${#b_eps[@]} > 0 || oot )) || incomplete+=("build probe: no exposed TCP port on a probe network to try")
# docker0 must be readable with a clean exit and carry exactly one IPv4 address (S4 decision 5; Codex PR510-r1; `iface_ipv4`).
iface_ipv4 bridge_addr docker0
bprobe="skipped"
missing=""
look applied 5 cat "$DIR/isolation/installed.rules"
for r in "${BRIDGE_DROPS[@]}"; do
  [[ $'\n'"$applied"$'\n' == *$'\n'"$r"$'\n'* ]] || { missing="$r"; break; }
done
if [[ ! "$bridge_addr" =~ $PRIVATE_ADDR ]]; then
  fail "AT12b: docker0 is ${bridge_addr:-unreadable}, not one private IPv4 address"
elif [[ -n "$missing" ]]; then
  fail "AT12b: the applied block does not cover docker0 (missing: $missing)"
elif [[ -z "$img" ]]; then
  (( ${#probe_nets[@]} )) || incomplete+=("build probe: no pinned probe image")
elif (( oot )); then
  :  # out of time while collecting endpoints: already one failure line
else
  bdir="$(mktemp -d 2>/dev/null)" && [[ -d "$bdir" ]] || bdir=""
  if [[ -z "$bdir" ]]; then
    fail "AT12b: cannot make a build context"
  else
    trap 'rm -rf "$bdir"' EXIT
    btag="devos-iso-probe-build-$$"
    built=0
    GW="${bridge_addr%/*}"
    btargets=()
    for p in $ADMIN_PORTS; do btargets+=("$GW:$p"); done
    btargets+=("169.254.169.254:80")
    for g in "${b_gws[@]}"; do btargets+=("$g:443"); done
    btargets+=("${b_eps[@]}")
    if [[ -n "$ts" ]]; then btargets+=("$ts:443"); else incomplete+=("build probe: no tailscale0 IPv4"); fi
    # bx is the build's exit status: 0 built, 1 docker failed the build, 124 the timeout, 137 killed after the grace (TMO -k), 98 no time left, anything else an
    # infrastructure fault. Each build gets at most BUILD_S and never more than what is left of BUDGET_S (see `step`).
    # Every build has its own tag, so no build can leave an untagged image behind by moving a shared tag (Codex review of PR507-r4);
    # the tag of each build that finished is kept in btags and removed at the end.
    btags=(); nb=0
    bbuild() {
      built=1; nb=$((nb + 1))
      # No docker build flag means "never pull" (--pull=false only skips a re-pull of a base that is present), so the pinned base is
      # checked again right before each build; a prune in the seconds after this check is the accepted window (S4 decision 22).
      step "$EX" image inspect --format '{{.Id}}' "$img"
      if (( sx != 0 )); then fail "AT12b: the pinned probe image is gone before build $nb (not building: it could be pulled)"; bx=$sx; bout=""; return 0; fi
      STEP_ERR=1; step "$BUILD_S" build --no-cache --pull=false --progress=plain -t "$btag-$nb" "$1"; STEP_ERR=0
      bx=$sx; bout="$sout"; (( bx == 0 )) && btags+=("$btag-$nb"); return 0
    }
    # The fixtures. The outside files hold text that only appears in a build's output if the build read them; each is
    # read back after writing, and the controls are copies of those same files (Codex PR507-r3).
    fx=1
    mkdir -p "$bdir/net" "$bdir/sym-dockerfile" "$bdir/sym-file" "$bdir/ctl-dockerfile" "$bdir/ctl-file" "$bdir/outside" || { fail "AT12b: could not make the build contexts"; fx=0; }
    if (( fx )); then
      PROBE_JS='const net=require("net");const [,,url,...t]=process.argv;
const tcp=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:+p});const done=x=>{s.destroy();r(x)};s.setTimeout(3000,()=>done("timeout"));
s.on("connect",()=>done("open"));s.on("error",e=>done(e.code==="ECONNREFUSED"?"refused":/EHOSTUNREACH|ENETUNREACH|EACCES|EPERM/.test(e.code)?"unreachable":"error"))});
(async()=>{const r=await Promise.all(t.map(x=>{const[h,p]=x.split(":");return tcp(h,p)}));t.forEach((x,i)=>console.log(x+" "+r[i]));
let e="blocked";try{const r=await fetch(url,{signal:AbortSignal.timeout(5000)});e="status-"+r.status}catch{}console.log("egress "+e)})();
'
      printf -v df_net 'FROM %s\nCOPY probe.js /probe.js\nRUN node /probe.js %s %s\n' "$img" "$EGRESS_URL" "${btargets[*]}"
      printf -v df_out 'FROM %s\nRUN printf "%%s%%s" LEAK ED-DOCKERFILE\n' "$img"
      # The context-file RUN prints REACHED first (split, so the Dockerfile text echoed in a build log never matches): a
      # refusal must stop the build before that step (S4 decision 23).
      printf -v df_file 'FROM %s\nCOPY leak /leak\nRUN printf "%%s%%s\\n" REAC HED; if [ -L /leak ]; then printf "%%s%%s" EVAL UATED; else cat /leak && printf "%%s%%s" EVAL UATED; fi\n' "$img"
      must "write the probe program" wr "$bdir/net/probe.js" "$PROBE_JS" "require" || fx=0
      must "write the probe Dockerfile" wr "$bdir/net/Dockerfile" "$df_net" "probe.js" || fx=0
      must "write the outside Dockerfile" wr "$bdir/outside/dockerfile" "$df_out" "ED-DOCKERFILE" || fx=0
      must "write the outside file" wr "$bdir/outside/file" "LEAKED-FILE"$'\n' "LEAKED-FILE" || fx=0
      must "write the context Dockerfile" wr "$bdir/sym-file/Dockerfile" "$df_file" "EVAL" || fx=0
      must "write the control Dockerfile" wr "$bdir/ctl-file/Dockerfile" "$df_file" "EVAL" || fx=0
      must "link the Dockerfile symlink" ln -s ../outside/dockerfile "$bdir/sym-dockerfile/Dockerfile" || fx=0
      must "link the context symlink" ln -s ../outside/file "$bdir/sym-file/leak" || fx=0
      [[ -L "$bdir/sym-dockerfile/Dockerfile" && -L "$bdir/sym-file/leak" ]] || { fail "AT12b: the symlink fixtures were not made"; fx=0; }
    fi
    if (( fx )); then
      bbuild "$bdir/net"
      if (( bx == 0 )); then
        out="$bout"
        for x in "${btargets[@]}"; do
          r="$(printf '%s\n' "$out" | sed -n "s/^#[0-9]* [0-9.]* ${x//./\\.} \([a-z]*\)$/\1/p" | head -n1)"
          case "$r" in timeout|unreachable) ;; "") fail "AT12b: $x not probed" ;; *) fail "AT12b: $x $r" ;; esac
        done
        eg="$(printf '%s\n' "$out" | sed -n 's/^#[0-9]* [0-9.]* egress \(blocked\|status-[0-9]\{3\}\)$/\1/p' | head -n1)"
        [[ "$eg" == status-200 ]] || fail "AT12b: the public HTTPS GET gave ${eg:-nothing}"
      elif (( bx != 98 )); then
        fail "AT12b: the build of the probe context did not finish"
      fi
    fi
    # Build output is never matched through `printf | grep -q` (under pipefail an early grep exit can fail the pipeline and
    # hide a leak marker): fixed markers are bash pattern matches, the refusal and fault wording a grep on a here-string whose
    # error status (2) never counts as "no fault" (S4 decision 20).
    # Containment: refuse, or do not read the outside file. A control build (copies of the same outside files, no symlink)
    # must show the marker first: otherwise "no marker" could mean a broken fixture or a Docker fault, not containment. The
    # symlink build may end 0 (built, nothing leaked) or 1 (refused); any other status is a fault, never "contained".
    # Docker exits 1 for a refused context and for a daemon or storage fault alike, so exit 1 counts as a refusal only when its
    # output names the refusal and none of the infrastructure faults; a symlinked file that builds must show that its steps ran.
    # Only wording that names the refusal counts (a bare "symlink" does not: "failed to create symlink: operation not permitted" is a fault, Codex PR512-r1); a bare "failed to read dockerfile" (e.g. "too many open files") is a fault (Codex PR510-r1).
    REFUSAL='symlink.*(points|resolves|leads|is) outside|outside (of )?the (build )?context|escapes (from )?the (build )?context|resolves outside'
    # A missing Dockerfile counts as the refusal only for the symlinked-Dockerfile build; for the context-file build the Dockerfile is an
    # ordinary file, so that wording would mean a broken fixture, not containment (Codex PR510-r2).
    REFUSAL_DF='(failed to read dockerfile|cannot locate specified dockerfile).*(no such file or directory|not found)'
    # One refusal rule for both fixtures (S4 decision 23, Codex PR512-r7): a contained builder resolves the symlink inside the
    # context, finds nothing there and reports the fixture's OWN in-context path as absent. So each fixture names its link path
    # once (LINK) and the "absent" form is built from it, case-sensitively (the outside files are lower-case `outside/...`, so
    # an echo of them never counts), instead of a hand-kept list of builder wordings per fixture.
    declare -A LINK=([dockerfile]=Dockerfile [file]=leak)
    INFRA='too many open files|cannot allocate|read-only file system|cannot connect|docker daemon is not running|error during connect|no space left|input/output|permission denied|timed? ?out|deadline exceeded|connection (refused|reset)|unauthorized|pull access|resolve source metadata|manifest|containerd|overlay|storage'
    for kind in dockerfile file; do
      (( fx && ! oot )) || break
      mk="LEAKED-FILE"; msg="a context symlink to a file outside it was read"; ctl="$bdir/ctl-file/leak"; src="$bdir/outside/file"; link="$bdir/sym-file/leak"
      if [[ "$kind" == dockerfile ]]; then mk="LEAKED-DOCKERFILE"; msg="a Dockerfile symlinked outside its context was built"; ctl="$bdir/ctl-dockerfile/Dockerfile"; src="$bdir/outside/dockerfile"; link="$bdir/sym-dockerfile/Dockerfile"; fi
      must "copy the outside $kind to its control" cp "$src" "$ctl" || continue
      bbuild "$bdir/ctl-$kind"
      (( bx == 98 )) && break
      if (( bx != 0 )) || [[ "$bout" != *"$mk"* ]]; then
        fail "AT12b: the $kind containment control did not run as expected (status $bx)"; continue
      fi
      [[ -r "$link" ]] || { fail "AT12b: the $kind symlink fixture points at nothing (its outside file is gone)"; continue; }
      bbuild "$bdir/sym-$kind"
      (( bx == 98 )) && break
      # Refused = exit 1, and no step after the link ran (neither the leak marker nor REACHED), and the output says the link
      # leads outside or that the fixture's own path is absent, and names no infrastructure fault (grep 2 is never "no fault").
      refused=0
      rx="$REFUSAL"; [[ "$kind" == dockerfile ]] && rx="$REFUSAL|$REFUSAL_DF"
      gone="(^|[[:space:]/\"'])${LINK[$kind]}[\"']?: (not found|[Nn]o such file or directory)"
      said=0; grep -Eqi -- "$rx" <<<"$bout" && said=1; grep -Eq -- "$gone" <<<"$bout" && said=1
      if (( bx == 1 && said )) && [[ "$bout" != *"$mk"* && "$bout" != *REACHED* ]]; then
        grep -Eqi -- "$INFRA" <<<"$bout"; (( $? == 1 )) && refused=1
      fi
      if [[ "$bout" == *"$mk"* ]]; then fail "AT12b: $msg"
      elif (( refused )); then :
      elif [[ "$kind" == file ]] && (( bx == 0 )) && [[ "$bout" == *EVALUATED* ]]; then :
      else fail "AT12b: the $kind symlink build was neither refused nor shown to stay inside its context (status $bx)"; fi
    done
    # Cleanup goes through `step` too, with no reserve, and its status is checked: a leaked probe image is a failure.
    if (( built )); then
      rmok=1; RES=0
      for t in "${btags[@]}"; do
        step "$EX" image rm -f "$t"
        (( sx == 0 )) || { fail "AT12b: the throwaway image $t was not removed (status $sx)"; rmok=0; }
      done
      RES=5
      (( rmok )) && bprobe="ran"
    fi
  fi
fi

if (( ${#fails[@]} )); then
  printf '%s\n' "${fails[@]:0:10}"
  echo "fail: ${#fails[@]} problem(s); AT11 checked $checked container(s); AT10 $at10; AT12b $bprobe"
  exit 1
fi
[[ "$at10" == ran && -z "${at10_declared:-}" ]] && echo "note: AT10's declared-egress half is not yet testable (no probe stack has declared egress, DEVOS-201)"
if [[ "$at10" == skipped ]]; then echo "skipped: AT11 passed on $checked container(s); no ${PROBE_SLUG} network, so AT10 did not run"; exit 3; fi
if (( ${#incomplete[@]} )); then echo "skipped: AT10 incomplete (${incomplete[*]:0:4}); everything probed passed, AT11 on $checked container(s)"; exit 3; fi
echo "ok: AT11 passed on $checked container(s); AT10 passed on ${#probe_nets[@]} probe network(s); AT12b build probe $bprobe and passed"
exit 0
