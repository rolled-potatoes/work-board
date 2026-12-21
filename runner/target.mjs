import { join } from "node:path";

// Chooses how to reach the local daemon from `paseo daemon status --json`.
// Paseo 0.22+ admits owner clients on a private Unix socket (or Windows pipe)
// named by `ownerEndpoint` and no longer writes `local-credential`. Older
// daemons only listen on loopback TCP and expect that file.
export function daemonTarget(status) {
  const version = status.daemonVersion ? ` ${status.daemonVersion}` : "";
  if (status.localDaemon !== "running")
    throw new Error(`로컬 Paseo 데몬${version}이 실행 중이 아닙니다(localDaemon: ${status.localDaemon ?? "없음"}).`);
  const owner = status.ownerEndpoint?.trim();
  if (owner) {
    const connection = /^(unix|pipe):\/\//.test(owner)
      ? owner
      : owner.startsWith("\\\\.\\pipe\\")
        ? `pipe://${owner}`
        : `unix://${owner}`;
    return { connection, via: `Paseo${version} 소유자 소켓 ${owner}` };
  }
  // Read the local credential only for a loopback connection to this daemon.
  const port = /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d+)$/.exec(status.listen ?? "")?.[1];
  if (!port)
    throw new Error(
      `로컬 Paseo 데몬${version}의 접속 주소를 찾지 못했습니다(ownerEndpoint 없음, listen: ${status.listen ?? "없음"}).`,
    );
  return {
    connection: `127.0.0.1:${port}`,
    credentialFile: join(status.home, "local-credential"),
    via: `Paseo${version} TCP 127.0.0.1:${port}, 로컬 인증 파일`,
  };
}
