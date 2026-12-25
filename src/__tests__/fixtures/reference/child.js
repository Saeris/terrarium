// A process that stands where the reference PDS's would, and says on stdout and stderr what `TERRARIUM_FAKE_CHILD` asks of it: `stray`, a line that only looks like JSON, then that it's ready; `environment`, the names in its environment, then that it's ready; `exits`, where its data is, then it stops before it's ready; `slow`, which process it is, and nothing more; `loading`, the same, and it doesn't hear its input close, as the reference PDS's doesn't until it has loaded. It stops when its input closes otherwise, as the reference PDS's does.
import process from "node:process";
import { setInterval } from "node:timers";

const mode = process.env.TERRARIUM_FAKE_CHILD;

if (mode === "stray") {
  // What `console.log({ a: 1 })` prints: not JSON.
  process.stdout.write("{ a: 1 }\n");
  process.stdout.write(`${JSON.stringify({ ready: true, port: 1 })}\n`);
}

if (mode === "environment") {
  process.stdout.write(`${Object.keys(process.env).join(" ")}\n`);
  process.stdout.write(`${JSON.stringify({ ready: true, port: 1 })}\n`);
}

if (mode === "exits") {
  process.stderr.write(`gave up in ${process.env.PDS_DATA_DIRECTORY}\n`);
  process.exit(3);
}

if (mode === "slow" || mode === "loading") {
  process.stdout.write(`still loading, as process ${process.pid}\n`);
}

if (mode === "loading") {
  setInterval(() => undefined, 1000);
} else {
  process.stdin.on("end", () => {
    process.exit(0);
  });
}

process.stdin.resume();
