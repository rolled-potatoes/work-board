import assert from "node:assert/strict";
import { test } from "node:test";
import { daemonTarget } from "../runner/target.mjs";

const status = (change = {}) => ({
  home: "/Users/u/.paseo",
  listen: "127.0.0.1:6767",
  localDaemon: "running",
  daemonVersion: "0.22.1",
  ...change,
});

test("a daemon with an owner endpoint is reached through that socket without the credential file", () => {
  const target = daemonTarget(status({ ownerEndpoint: "/var/folders/x/T/paseo-501/owner-abc.sock" }));
  assert.equal(target.connection, "unix:///var/folders/x/T/paseo-501/owner-abc.sock");
  assert.equal(target.credentialFile, undefined);
  assert.match(target.via, /0\.22\.1 소유자 소켓/);
});

test("owner endpoints that already name a scheme or a Windows pipe keep their kind", () => {
  assert.equal(daemonTarget(status({ ownerEndpoint: "unix:///tmp/o.sock" })).connection, "unix:///tmp/o.sock");
  assert.equal(daemonTarget(status({ ownerEndpoint: "\\\\.\\pipe\\paseo-owner" })).connection, "pipe://\\\\.\\pipe\\paseo-owner");
});

test("an older daemon without an owner endpoint still uses loopback TCP and the local credential file", () => {
  const target = daemonTarget(status({ daemonVersion: "0.21.5", listen: "localhost:7000" }));
  assert.equal(target.connection, "127.0.0.1:7000");
  assert.equal(target.credentialFile, "/Users/u/.paseo/local-credential");
});

test("a stopped daemon or a non-loopback listen address explains why it cannot connect", () => {
  assert.throws(() => daemonTarget(status({ localDaemon: "stopped" })), /실행 중이 아닙니다\(localDaemon: stopped\)/);
  assert.throws(() => daemonTarget(status({ listen: "10.0.0.2:6767" })), /ownerEndpoint 없음, listen: 10\.0\.0\.2:6767/);
});
