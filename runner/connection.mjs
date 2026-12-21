import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createHostClient } from "@getpaseo/client/node";
import { daemonTarget } from "./target.mjs";

export async function connect(home) {
  const status = JSON.parse(
    execFileSync(
      "paseo",
      [...(home ? ["--home", home] : []), "daemon", "status", "--json"],
      {
        encoding: "utf8",
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
  const target = daemonTarget(status);
  const daemon = createHostClient(target.connection, {
    clientId: "workboard-" + process.pid,
    clientType: "cli",
    connectTimeoutMs: 7000,
    reconnect: { enabled: false },
    ...(target.credentialFile ? { localCredential: () => readCredential(target.credentialFile) } : {}),
  });
  try {
    await daemon.connect();
    return daemon;
  } catch (e) {
    await daemon.close();
    throw new Error(`Paseo 데몬에 접속하지 못했습니다(${target.via}): ${e.message}`);
  }
}

async function readCredential(file) {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    throw new Error(`로컬 인증 파일 ${file}이 없고 데몬 상태에 ownerEndpoint도 없습니다. Paseo의 로컬 접속 방식이 바뀌었는지 확인하세요.`);
  }
}
