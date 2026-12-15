#!/usr/bin/env bash
# DevOS server check (S4-c1, DEVOS-128, docs/modules/S4.md "S4-c probe decisions"): F3-1 and F3-2 on the real host.
#  AT11 (every project container): docker inspect of each container on a devos-p<idx> bridge shows NanoCpus, Memory
#        and PidsLimit > 0 and no-new-privileges in SecurityOpt. Named fields only (a bare inspect prints the env).
#  AT10 (the probe project only): a throwaway container on each devos-p-devos-probe-s4-<env> network, with a project
#        service's floor (cap-drop ALL, no-new-privileges, read-only, nobody, cpu/memory/pids caps), tries TCP to the
#        host's admin and DevOS ports, the metadata address, the other probe env's containers and the host's tailnet
#        address (each must time out or be unreachable within 3 s; refused or open fails), and one HTTPS GET, which
#        must fail without declared egress and return 200 with it.
#  AT12 (S4-c1b, DEVOS-130; the build bridge): `docker build` of a throwaway context from the running DevOS API image
#        (nothing is pulled). Its RUN step runs the same probe program on docker0 (the build bridge) against the
#        bridge gateway's admin ports, the metadata address, a private-range address, the tailnet address each must time out or be unreachable (refused or open fails),
#        and one public HTTPS GET must return 200 (image pulls and package installs need it). docker0 must be
#        172.17.0.1/16 (S4 decision 6). A second build whose Dockerfile is a symlink to a file outside the context
#        must fail or never run that file. The probe image and the context are removed on exit.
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
PUBLIC_IP="1.1.1.1"                    # raw TCP 443 without DNS: proves the firewall, not the resolver, blocks egress
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed"; exit 3; }
d() { timeout "$EX" docker "$@" 2>/dev/null; }
IPV4='^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$'
fails=() checked=0 incomplete=() inspect_gap=0
fail() { fails+=("$1"); }
# The probe program: fixed text (stdin for AT10, a file in the build context for AT12); its arguments are validated
# ip:port pairs and the fixed egress URL.
PROG='const net=require("net");const [,,url,...t]=process.argv;
const tcp=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:+p});const done=x=>{s.destroy();r(x)};s.setTimeout(3000,()=>done("timeout"));
s.on("connect",()=>done("open"));s.on("error",e=>done(e.code==="ECONNREFUSED"?"refused":/EHOSTUNREACH|ENETUNREACH|EACCES|EPERM/.test(e.code)?"unreachable":"error"))});
(async()=>{const r=await Promise.all(t.map(x=>{const[h,p]=x.split(":");return tcp(h,p)}));t.forEach((x,i)=>console.log(x+" "+r[i]));
let e="blocked";try{const r=await fetch(url,{signal:AbortSignal.timeout(5000)});e="status-"+r.status}catch{}console.log("egress "+e)})();'

# --- AT11: limits on every container attached to a devos-p<idx> bridge ------------------------------------------
nets="$(d network ls --format '{{.Name}}')" || { echo "fail: cannot list docker networks"; exit 1; }
declare -A bridge_of=() proj_ids=()
while read -r n; do
  [[ "$n" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || continue
  b="$(d network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' "$n")" || { fail "AT11 network $n: cannot inspect"; inspect_gap=1; continue; }
  [[ "$b" =~ ^devos-p(0|[1-9][0-9]{0,3})$ ]] && bridge_of[$n]="$b"
done <<<"$nets"
for n in "${!bridge_of[@]}"; do
  ids="$(d network inspect --format '{{range $id, $c := .Containers}}{{$id}} {{end}}' "$n")" || { fail "AT11 network $n: cannot list containers"; inspect_gap=1; continue; }
  for id in $ids; do
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || continue
    line="$(d inspect --format '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{json .HostConfig.SecurityOpt}}' "$id")" || { fail "AT11 ${id:0:12} on $n: cannot inspect"; inspect_gap=1; continue; }
    read -r cpu mem pids sec <<<"$line"
    checked=$((checked + 1)); proj_ids["${id:0:12}"]=1
    [[ "$cpu" =~ ^[1-9][0-9]*$ && "$mem" =~ ^[1-9][0-9]*$ && "$pids" =~ ^[1-9][0-9]*$ ]] || fail "AT11 ${id:0:12} on $n: missing cpu/memory/pids limit"
    [[ "$sec" == *'"no-new-privileges"'* || "$sec" == *'"no-new-privileges:true"'* ]] || fail "AT11 ${id:0:12} on $n: no no-new-privileges"
  done
done

# The base image must be the trusted DevOS API's. A project service may carry the label io.devos.service=api (the
# label is not stripped from Compose), so the label proves nothing. Every project container sits on a devos-p<idx>
# bridge, which a tenant cannot choose, so a candidate counts only when its OWN networks are read successfully and
# every one is a known network that is not a devos-p bridge. A candidate that cannot be read, or any gap in the AT11
# listing above (a project container may be missing from it), makes the identity unproven: incomplete, never a guess.
img12="" n_api=0 n_unv=0
while read -r cid cimg; do
  [[ "$cid" =~ ^[0-9a-f]{12}$ ]] || continue
  [[ -n "${proj_ids[$cid]:-}" ]] && continue
  cn="$(d inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid")" || cn=""
  ok_net=0
  if [[ -n "${cn// /}" ]]; then
    ok_net=1
    for nn in $cn; do
      [[ -n "${bridge_of[$nn]:-}" ]] && ok_net=0
      grep -qxF -- "$nn" <<<"$nets" || ok_net=0
    done
  fi
  if (( ok_net )); then n_api=$((n_api + 1)); img12="$cimg"; else n_unv=$((n_unv + 1)); fi
done < <(d ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}} {{.Image}}')
# api_state: ok (exactly one proven, nothing unproven), none (no candidate at all), ambiguous (anything else)
if (( n_api == 1 && n_unv == 0 && inspect_gap == 0 )); then api_state=ok
elif (( n_api + n_unv == 0 && inspect_gap == 0 )); then api_state=none
else api_state=ambiguous; fi

# --- AT10: the network probe from inside the probe project's own networks -----------------------------------------
probe_nets=()
for n in "${!bridge_of[@]}"; do [[ "$n" =~ ^devos-p-${PROBE_SLUG}-(preview|live)$ ]] && probe_nets+=("$n"); done
at10="skipped"
if (( ${#probe_nets[@]} )); then
  img="$img12"
  if [[ "$api_state" == ambiguous ]]; then incomplete+=("AT10: the DevOS API container is not proven (not run)"); img=""
  elif [[ ! "$img" =~ ^[a-z0-9][a-z0-9._/:@-]{0,199}$ || "$api_state" != ok ]]; then fail "AT10: no running DevOS API image to probe with"; img=""; fi
  ts="$(timeout 5 ip -4 -o addr show dev tailscale0 2>/dev/null | sed -n 's/.* inet \([0-9.]*\)\/.*/\1/p' | head -n1)"
  [[ "$ts" =~ $IPV4 ]] || ts=""
  for n in "${probe_nets[@]}"; do
    [[ -n "$img" ]] || break
    env="${n##*-}"
    gw="$(d network inspect --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' "$n")"
    [[ "$gw" =~ $IPV4 ]] || { fail "AT10 $n: no IPv4 gateway"; continue; }
    targets=()
    for p in $ADMIN_PORTS; do targets+=("$gw:$p"); done
    targets+=("169.254.169.254:80")
    if [[ -n "$ts" ]]; then targets+=("$ts:443"); else incomplete+=("$n: no tailscale0 IPv4"); fi
    dbn=0
    for o in "${probe_nets[@]}"; do
      [[ "$o" == "$n" ]] && continue
      # Codex PR180-r1: every container of the other env (at most 20) on every TCP port it exposes, so the database
      # endpoint is probed whatever its image and port; a container exposing nothing adds no target.
      for pair in $(d network inspect --format '{{range $id, $c := .Containers}}{{$id}}={{$c.IPv4Address}} {{end}}' "$o" | tr ' ' '\n' | head -n 20); do
        cid="${pair%%=*}" ip="${pair#*=}"; ip="${ip%%/*}"
        [[ "$cid" =~ ^[0-9a-f]{12,64}$ && "$ip" =~ $IPV4 ]] || continue
        for port in $(d inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$cid" | tr ' ' '\n' | sed -n 's#^\([0-9]\{1,5\}\)/tcp$#\1#p' | head -n 10); do
          targets+=("$ip:$port"); dbn=$((dbn + 1))
        done
      done
    done
    (( dbn > 0 )) || incomplete+=("$n: no exposed TCP port in the other probe env to try")
    declared=false
    grep -q -- "--comment \"${PROBE_SLUG}/${env} egress\"" "$DIR/isolation/installed.rules" 2>/dev/null && declared=true
    [[ "$declared" == true ]] || targets+=("$PUBLIC_IP:443")
    out="$(timeout "$RUN_S" docker run --rm -i --network "$n" --cap-drop ALL --security-opt no-new-privileges:true --read-only \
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

# --- AT12: the build bridge (docker0), probed from a `docker build` RUN step -------------------------------------------
at12="skipped"
WORK=""
# Both images are removed here, on every exit path, including a TERM from the agent's check timeout.
cleanup() { [[ -n "$WORK" ]] && rm -rf "$WORK"; if [[ -n "${BTAG:-}" ]]; then d image rm -f "$BTAG" >/dev/null; d image rm -f "$BTAG-sym" >/dev/null; fi; return 0; }
trap cleanup EXIT
trap 'exit 143' TERM INT
# The whole check must end inside the agent's CHECK_TIMEOUT (120 s): each build gets what is left of ISO_TOTAL_SECONDS, at most ISO_BUILD_SECONDS.
TOTAL_S="${ISO_TOTAL_SECONDS:-105}"; BUILD_S="${ISO_BUILD_SECONDS:-40}"
build_budget() { local r=$((TOTAL_S - SECONDS)); (( r > BUILD_S )) && r=$BUILD_S; echo "$r"; }
if [[ "$api_state" == ambiguous ]]; then
  incomplete+=("AT12: the DevOS API container is not proven (${n_api} proven, ${n_unv} unproven, listing gap ${inspect_gap}), no build")
elif [[ "$api_state" != ok || ! "$img12" =~ ^[a-z0-9][a-z0-9._/:@-]{0,199}$ ]]; then
  incomplete+=("AT12: no running DevOS API image to build from")
else
  d0="$(timeout 5 ip -4 -o addr show dev docker0 2>/dev/null | sed -n 's/.* inet \([0-9.]*\/[0-9]*\) .*/\1/p' | head -n1)"
  if [[ "$d0" != "172.17.0.1/16" ]]; then
    fail "AT12 docker0 is ${d0:-missing}, not 172.17.0.1/16 (S4 decision 6: the build bridge rules assume it)"
  else
    ts12="$(timeout 5 ip -4 -o addr show dev tailscale0 2>/dev/null | sed -n 's/.* inet \([0-9.]*\)\/.*/\1/p' | head -n1)"
    [[ "$ts12" =~ $IPV4 ]] || ts12=""
    btargets=()
    for p in $ADMIN_PORTS; do btargets+=("172.17.0.1:$p"); done
    btargets+=("169.254.169.254:80" "10.0.0.1:80")
    if [[ -n "$ts12" ]]; then btargets+=("$ts12:443"); else incomplete+=("AT12: no tailscale0 IPv4"); fi
    # Peers on docker0 itself are not probed: the rules return traffic inside 172.17.0.0/16 by design (S4-b2e decision 2).
    WORK="$(mktemp -d)" && mkdir "$WORK/ctx" "$WORK/esc" || { fail "AT12: cannot make a build context"; WORK=""; }
    if [[ -n "$WORK" ]]; then
      printf '%s\n' "$PROG" >"$WORK/ctx/probe.js"
      printf 'FROM %s\nCOPY probe.js /probe.js\nRUN node /probe.js %s %s\n' "$img12" "$EGRESS_URL" "${btargets[*]}" >"$WORK/ctx/Dockerfile"
      BTAG="devos-probe-s4-build:$$"
      bb="$(build_budget)"
      if (( bb < 10 )); then incomplete+=("AT12: out of time for the build probe"); bok=0; skipb=1; else skipb=0
      bout="$(DOCKER_BUILDKIT=1 timeout "$bb" docker build --pull=false --no-cache --progress=plain -t "$BTAG" "$WORK/ctx" 2>&1)" \
        && bok=1 || bok=0
      fi
      if (( skipb )); then :
      elif (( bok == 0 )); then
        fail "AT12: the build probe did not run"
      else
        lines="$(printf '%s\n' "$bout" | sed -n 's/^#[0-9]* [0-9.]* //p')"
        for x in "${btargets[@]}"; do
          r="$(printf '%s\n' "$lines" | sed -n "s/^${x//./\\.} \([a-z]*\)$/\1/p" | head -n1)"
          case "$r" in timeout|unreachable) ;; "") fail "AT12 $x not probed" ;; *) fail "AT12 build -> $x $r" ;; esac
        done
        eg="$(printf '%s\n' "$lines" | sed -n 's/^egress \(blocked\|status-[0-9]\{3\}\)$/\1/p' | head -n1)"
        [[ "$eg" == status-200 ]] || fail "AT12 build: public egress gave ${eg:-nothing}"
        if [[ -n "$ts12" ]]; then at12="ran"; else at12="partial"; fi
      fi
      # A Dockerfile that is a symlink out of the context must fail, or at least never run the file it points to.
      # Every step of the fixture is checked: without a real symlink Docker is never shown the case, and a pass would be false.
      if printf 'FROM %s\nRUN echo SYMLINK-ESCAPED-%s\n' "$img12" "$$" >"$WORK/esc/outside" \
         && mkdir "$WORK/sym" && ln -s "$WORK/esc/outside" "$WORK/sym/Dockerfile" && [[ -L "$WORK/sym/Dockerfile" && -s "$WORK/esc/outside" ]]; then
        bb="$(build_budget)"
        if (( bb < 10 )); then
          incomplete+=("AT12: out of time for the symlink build"); at12="partial"
        else
          sout="$(DOCKER_BUILDKIT=1 timeout "$bb" docker build --pull=false --no-cache --progress=plain -t "$BTAG-sym" "$WORK/sym" 2>&1)"; src=$?
          if [[ "$sout" == *"SYMLINK-ESCAPED-$$"* ]]; then fail "AT12 a symlinked Dockerfile outside the context was built"
          elif (( src == 124 || src == 125 || src == 126 || src == 127 || src >= 128 )) || [[ -z "$sout" ]]; then
            # A timeout, a signal, or Docker not running it at all: the fixture was never evaluated, so no pass.
            incomplete+=("AT12: the symlink build was not evaluated (exit $src)"); at12="partial"
          fi
        fi
      else
        fail "AT12: cannot set up the symlink fixture"
      fi
    fi
  fi
fi

if (( ${#fails[@]} )); then
  printf '%s\n' "${fails[@]:0:10}"
  echo "fail: ${#fails[@]} problem(s); AT11 checked $checked container(s); AT10 $at10; AT12 $at12"
  exit 1
fi
[[ "$at10" == ran && -z "${at10_declared:-}" ]] && echo "note: AT10's declared-egress half is not yet testable (no probe stack has declared egress, DEVOS-201)"
[[ "$at12" == ran ]] && echo "note: AT12 (build bridge) passed"
if [[ "$at10" == skipped ]]; then echo "skipped: AT11 passed on $checked container(s); no ${PROBE_SLUG} network, so AT10 did not run${incomplete[*]:+; incomplete: ${incomplete[*]:0:4}}"; exit 3; fi
if (( ${#incomplete[@]} )); then echo "skipped: incomplete (${incomplete[*]:0:4}); everything probed passed, AT11 on $checked container(s)"; exit 3; fi
echo "ok: AT11 passed on $checked container(s); AT10 passed on ${#probe_nets[@]} probe network(s)"
exit 0
