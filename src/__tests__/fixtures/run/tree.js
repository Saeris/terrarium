// What a test runner is to `terrarium run`: a process that starts another. It writes down both pids and where its sandbox is, and both run until they're ended, or for two minutes, so a test that fails leaves nothing for long. With `stubborn`, neither heeds a signal it can refuse.

import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers";

const [out = "", stubborn] = process.argv.slice(2);
const waits = `${stubborn === "stubborn" ? 'for (const each of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(each, () => {});' : ""} setTimeout(() => {}, 120_000); process.send("up");`;
const { NODE_OPTIONS: _, ...env } = process.env;
const grandchild = spawn(process.execPath, ["-e", waits], {
  env,
  stdio: ["ignore", "ignore", "ignore", "ipc"]
});

if (stubborn === "stubborn") {
  for (const each of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(each, () => undefined);
  }
}

grandchild.once("message", () => {
  // Whole when it appears, for whoever is waiting to read it.
  writeFileSync(
    `${out}.part`,
    JSON.stringify({
      control: process.env.TERRARIUM_URL,
      pids: [process.pid, grandchild.pid]
    })
  );
  renameSync(`${out}.part`, out);
});
setTimeout(() => undefined, 120_000);
