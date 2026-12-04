import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";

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
  // Read the local credential only for a loopback connection to this daemon.
  const port = /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d+)$/.exec(
    status.listen,
  )?.[1];
  if (!port || status.localDaemon !== "running")
    throw new Error("로컬 Paseo 데몬을 확인하세요.");
  const daemon = createHostClient(`127.0.0.1:${port}`, {
    clientId: "workboard-" + process.pid,
    clientType: "cli",
    connectTimeoutMs: 7000,
    reconnect: { enabled: false },
    localCredential: async () =>
      (await readFile(join(status.home, "local-credential"), "utf8")).trim(),
  });
  try {
    await daemon.connect();
    return daemon;
  } catch (e) {
    await daemon.close();
    throw e;
  }
}
