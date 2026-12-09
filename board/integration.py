"""Read the agreed branch and, for PRs, the merge recorded by GitHub."""
import json
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlsplit

from .db import BoardError, now, require

SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
GITHUB = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)", re.ASCII)
FIELDS = ("repository", "source_branch", "commit", "branch")


class VerificationUnavailable(BoardError):
    """The verification source could not establish whether the commit is reflected."""


def command(*args):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=15, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationUnavailable(f"반영 근거를 조회할 수 없습니다. {error}") from error
    if result.returncode:
        if "merge-base" in args and "--is-ancestor" in args and result.returncode == 1:
            raise BoardError("검수 커밋이 대상 브랜치에 포함되지 않았습니다.")
        raise VerificationUnavailable(result.stderr.strip() or "반영 근거를 조회할 수 없습니다.")
    return result.stdout.strip()


def targets(values):
    require(values, "저장소와 검수 커밋, 출발·대상 브랜치를 지정하세요.")
    seen = set()
    for item in values:
        require(isinstance(item, dict) and set(item) == set(FIELDS)
                and all(isinstance(v, str) and v and "\x00" not in v for v in item.values()), "반영 대상 필드를 확인하세요.")
        repo = item["repository"]
        try:
            parsed = urlsplit(repo)
        except ValueError as error:
            raise BoardError("대상 Git 저장소 주소를 확인하세요.") from error
        remote = (parsed.scheme in ("https", "ssh") and parsed.hostname and not parsed.password
                  and (parsed.scheme == "ssh" or not parsed.username))
        file_url = parsed.scheme == "file" and not parsed.netloc and parsed.path.startswith("/")
        require(Path(repo).is_absolute() or remote or file_url, "대상 Git 저장소의 절대 경로 또는 URL을 입력하세요.")
        require(not parsed.query and not parsed.fragment, "인증 정보나 쿼리가 없는 저장소 주소를 사용하세요.")
        require(SHA.fullmatch(item["commit"]), "검수한 커밋의 전체 SHA를 입력하세요.")
        for branch in (item["source_branch"], item["branch"]):
            command("git", "check-ref-format", "refs/heads/" + branch)
        key = repo, item["branch"]
        require(key not in seen, "중복된 대상 브랜치입니다.")
        seen.add(key)
    return values


def github(repo, path):
    try:
        return json.loads(command("gh", "api", "--hostname", "github.com", f"repos/{repo}/{path}"))
    except ValueError as error:
        raise VerificationUnavailable(f"GitHub 응답을 확인하지 못했습니다. {error}") from error


def verify(target, pr_url=None):
    repo, source, reviewed, branch = (target[k] for k in FIELDS)
    ref = "refs/heads/" + branch
    proof = dict(target, ref=ref)
    if Path(repo).is_absolute():
        require(not pr_url, "PR은 합의한 GitHub 저장소에서 확인하세요.")
        # Pin the destination itself, even if a directory is moved inside another checkout.
        git = ["git", "--no-replace-objects", "-C", repo]
        common = command(*git, "rev-parse", "--path-format=absolute", "--git-common-dir")
        require(Path(common).resolve() in (Path(repo).resolve(), (Path(repo) / ".git").resolve()),
                "대상 저장소 루트를 확인하세요.")
        tip = command(*git, "show-ref", "--verify", "--hash", ref)
        require(command(*git, "cat-file", "-t", reviewed) == "commit", "검수 대상은 커밋이어야 합니다.")
        command(*git, "merge-base", "--is-ancestor", reviewed, tip)
    elif GITHUB.fullmatch(repo):
        slug = GITHUB.fullmatch(repo)[1]
        merged = reviewed
        if pr_url:
            match = re.fullmatch(re.escape(repo) + r"/pull/([1-9][0-9]*)", pr_url)
            require(match, "합의한 저장소의 PR URL을 입력하세요.")
            pr = github(slug, "pulls/" + match[1])
            require(pr["merged"] is True and pr["merged_at"] and pr["state"] == "closed", "실제 PR 병합을 기다립니다.")
            require(pr["base"]["repo"]["full_name"].lower() == slug.lower() and pr["base"]["ref"] == branch
                    and pr["head"]["sha"] == reviewed and pr["head"]["ref"] == source,
                    "PR의 저장소·대상·검수한 head가 결정과 다릅니다.")
            merged = pr["merge_commit_sha"]
            require(isinstance(merged, str) and SHA.fullmatch(merged), "병합 결과 커밋을 확인할 수 없습니다.")
            proof.update(pr_url=pr_url, merged_at=pr["merged_at"], merge_commit=merged)
        actual = github(slug, "git/ref/heads/" + quote(branch, safe="/"))
        require(actual["ref"] == ref and actual["object"]["type"] == "commit", "대상 ref를 확인할 수 없습니다.")
        tip = actual["object"]["sha"]
        require(isinstance(tip, str) and SHA.fullmatch(tip), "대상 커밋을 확인할 수 없습니다.")
        if tip != merged:
            compare = github(slug, f"compare/{merged}...{tip}")
            require(compare["status"] == "ahead" and compare["merge_base_commit"]["sha"] == merged,
                    "검수한 변경이 대상 브랜치에 포함되지 않았습니다.")
    else:
        require(not pr_url, "PR 검증에는 대상 GitHub 저장소의 HTTPS 주소를 사용하세요.")
        # Read the advertised ref into an isolated object database, outside every working checkout.
        with TemporaryDirectory() as directory:
            git = ["git", "--no-replace-objects", "-C", directory]
            command(*git, "init", "--bare", "--quiet")
            command(*git, "fetch", "--quiet", "--no-tags", "--filter=tree:0", repo, ref)
            tip = command(*git, "rev-parse", "--verify", "FETCH_HEAD")
            require(command(*git, "cat-file", "-t", reviewed) == "commit", "검수 대상은 커밋이어야 합니다.")
            command(*git, "merge-base", "--is-ancestor", reviewed, tip)
    return dict(proof, target_commit=tip, checked_at=now())
