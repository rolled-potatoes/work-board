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
if (( with_paseo )); then
  # The plugin is registered with the running daemon. Check it before changing any file.
  paseo daemon status --json | python3 -c '
import json, os, sys
status = json.load(sys.stdin)
if status.get("localDaemon") != "running":
    sys.exit("로컬 Paseo 데몬을 시작한 뒤 --paseo 설치를 실행하세요.")
with open(os.path.join(status["home"], "config.json")) as f:
    if json.load(f).get("pluginsEnabled") is not True:
        sys.exit("Paseo 설정에서 신뢰 플러그인을 활성화한 뒤 --paseo 설치를 실행하세요.")'
fi
# Cards that earlier builds are still executing have no way to continue here. Stop before changing anything.
python3 - <<'PY'
import os, pathlib, sqlite3, sys
base = pathlib.Path(os.environ.get("XDG_STATE_HOME") or pathlib.Path.home() / ".local/state")
path = pathlib.Path(os.environ.get("WORKBOARD_DB") or base / "workboard/board.db").expanduser()
if path.exists():
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version not in (0, 8):
        sys.exit(f"DB 판본 {version}은 바로 올릴 수 없습니다. 커밋 57333af를 설치해 한 번 연 뒤 다시 실행하세요.")
    if version:
        rows = db.execute("""SELECT DISTINCT t.id, json_extract(t.body,'$.title') FROM runs r JOIN tasks t ON t.id=r.task_id
                             WHERE t.status!='done' AND (r.mode='plan' OR r.state IN ('queued','working','review'))""").fetchall()
        if rows:
            print("기존 방식으로 진행 중인 카드가 있어 설치하지 않았습니다. 완료하거나 삭제한 뒤 다시 실행하세요.", file=sys.stderr)
            for row in rows:
                print(f"- {row[1]} ({row[0]})", file=sys.stderr)
            sys.exit(1)
PY
# Copy first and swap last, so a failed copy leaves the previous installation working.
# Files of earlier builds must not stay beside the new ones. The database lives elsewhere.
mkdir -p "$dst" "$(dirname "$bin")"
staged="$(mktemp -d "$dst/.install.XXXXXX")"
trap 'rm -rf "$staged"' EXIT
mkdir "$staged/board"
install -m 644 "$src"/board/*.py "$staged/board/"
install -m 644 "$src/README.md" "$staged/GUIDE.md"
install -m 755 "$src/workboard" "$staged/workboard"
[[ ! -d "$dst/board" ]] || mv "$dst/board" "$staged/previous"
mv "$staged/board" "$dst/board"
mv -f "$staged/GUIDE.md" "$staged/workboard" "$dst/"
rm -rf "$dst/web"
[[ -L "$bin" ]] || ln -s "$dst/workboard" "$bin"
# A delivery worker keeps running the code it started with. Answers are stored, so the next
# worker wakes with the updated code (after runner/paseo updates when --paseo is given).
killed_worker=0
if pkill -f -- "$dst/workboard worker" >/dev/null 2>&1 || pkill -f -- "$bin worker" >/dev/null 2>&1; then
  killed_worker=1
  for _ in $(seq 1 30); do
    if ! pgrep -f -- "$dst/workboard worker" >/dev/null 2>&1 && ! pgrep -f -- "$bin worker" >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
fi
pkill -f -- "$dst/workboard rpc" >/dev/null 2>&1 || true
pkill -f -- "$bin rpc" >/dev/null 2>&1 || true
if pgrep -f -- "$dst/workboard mcp" >/dev/null 2>&1 || pgrep -f -- "$bin mcp" >/dev/null 2>&1; then
  echo "열려 있는 세션의 보드 도구는 이전 판본으로 동작합니다. 새 판본은 새 세션부터 적용됩니다."
fi
echo "Workboard: $bin"
if (( ! with_paseo )); then
  if (( killed_worker )); then
    "$bin" worker --wake > /dev/null
    echo "Workboard 전달 워커를 새 판본으로 교체했습니다."
  fi
  if [[ -d "$dst/paseo" ]]; then
    echo "참고: 기존 Paseo 플러그인이 설치되어 있습니다. 화면과 러너도 함께 갱신하려면 ./install.sh --paseo를 실행하세요."
  fi
  exit 0
fi

rm -rf "$dst"/runner/*.mjs "$dst/paseo/client" "$dst/paseo/shared" "$dst/paseo/server"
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
if (( killed_worker )); then
  "$bin" worker --wake > /dev/null
  echo "Workboard 전달 워커를 새 판본으로 교체했습니다."
fi
verify_paseo
