#!/usr/bin/env bash
set -euo pipefail
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dst="$HOME/.local/share/workboard"
bin="$HOME/.local/bin/workboard"
usage() {
  echo "Usage: ./install.sh [--paseo] [--verify-only]"
}
with_paseo=0
verify_only=0
for option in "$@"; do
  case "$option" in
    --paseo) with_paseo=1 ;;
    --verify-only) verify_only=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

verify_paseo() {
  paseo plugin ls workboard --json | python3 -c '
import json, sys
plugins = json.load(sys.stdin)
if not any(p.get("id") == "workboard" and p.get("path") == sys.argv[1]
           and p.get("status") == "running" for p in plugins):
    sys.exit("설치 경로의 Workboard 플러그인 등록 및 실행 상태를 확인하세요.")
print("Paseo workboard: running")' "$dst/paseo"
}

if [[ -e "$bin" || -L "$bin" ]]; then
  [[ -L "$bin" && "$(readlink "$bin")" == "$dst/workboard" ]] || {
    echo "기존 명령과 설치 경로가 충돌합니다: $bin" >&2; exit 1;
  }
fi
if (( verify_only )); then
  [[ -x "$bin" ]] || { echo "Workboard 설치 명령을 찾을 수 없습니다: $bin" >&2; exit 1; }
  "$bin" --help > /dev/null
  if (( with_paseo )); then verify_paseo; fi
  echo "PASS workboard"
  exit 0
fi
mkdir -p "$dst/board" "$dst/web" "$(dirname "$bin")"
install -m 644 "$src"/board/*.py "$dst/board/"
install -m 644 "$src"/web/* "$dst/web/"
install -m 644 "$src/README.md" "$dst/GUIDE.md"
install -m 755 "$src/workboard" "$dst/workboard"
[[ -L "$bin" ]] || ln -s "$dst/workboard" "$bin"
# A delivery worker keeps running the code it started with. Deliveries are stored, so the next
# command starts a new worker that resends with the same message IDs.
if pkill -f -- "$dst/workboard worker"; then
  "$bin" board counts > /dev/null
  echo "Workboard 전달 워커를 새 판본으로 교체했습니다."
fi
echo "Workboard: $bin"
if (( ! with_paseo )); then exit 0; fi

# Read the selected local daemon's global switch before changing its plugin catalog.
daemon_home="$(paseo daemon status --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["home"])')"
python3 - "$daemon_home/config.json" <<'PY'
import json,sys
with open(sys.argv[1]) as f:
    if json.load(f).get("pluginsEnabled") is not True:
        sys.exit("Paseo 설정에서 신뢰 플러그인을 활성화한 뒤 --paseo 설치를 실행하세요.")
PY
mkdir -p "$dst/runner" "$dst/paseo/client" "$dst/paseo/shared" "$dst/paseo/server"
install -m 644 "$src"/runner/*.mjs "$src"/runner/package*.json "$dst/runner/"
install -m 644 "$src"/paseo/*.{json,md,tsx,ts} "$dst/paseo/"
install -m 644 "$src"/paseo/client/*.{ts,tsx} "$dst/paseo/client/"
install -m 644 "$src"/paseo/server/*.ts "$dst/paseo/server/"
install -m 644 "$src"/paseo/shared/*.ts "$dst/paseo/shared/"

dependencies() {
  local directory="$1"; shift
  if [[ ! -d "$directory/node_modules" || ! -f "$directory/node_modules/.workboard-lock" ]] ||
      ! cmp -s "$directory/package-lock.json" "$directory/node_modules/.workboard-lock"; then
    npm ci --prefix "$directory" --ignore-scripts --no-audit --no-fund "$@"
    cp "$directory/package-lock.json" "$directory/node_modules/.workboard-lock"
  fi
}
dependencies "$dst/runner"
dependencies "$dst/paseo" --legacy-peer-deps --include=dev
npm run --prefix "$dst/paseo" typecheck
existing="$(paseo plugin ls --json | python3 -c 'import json,sys; print(next((p["path"] for p in json.load(sys.stdin) if p["id"]=="workboard"), ""))')"
if [[ -n "$existing" ]]; then
  [[ "$existing" == "$dst/paseo" ]] || { echo "다른 workboard 플러그인이 등록되어 있습니다: $existing" >&2; exit 1; }
  paseo plugin reload workboard
else
  paseo plugin install "$dst/paseo"
fi
verify_paseo
