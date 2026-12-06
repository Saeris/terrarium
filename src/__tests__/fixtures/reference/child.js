// A process that stands where the reference PDS's would, and says on stdout and stderr what `TERRARIUM_FAKE_CHILD` asks of it: `stray`, a line that only looks like JSON, then that it's ready; `exits`, where its data is, then it stops before it's ready; `slow`, which process it is, and nothing more. It stops when its input closes, as the reference PDS's does.
import process from "node:process";

const mode = process.env.TERRARIUM_FAKE_CHILD;

if (mode === "stray") {
  // What `console.log({ a: 1 })` prints: not JSON.
  process.stdout.write("{ a: 1 }\n");
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
}

if (mode === "exits") {
  process.stderr.write(`gave up in ${process.env.PDS_DATA_DIRECTORY}\n`);
  process.exit(3);
}

if (mode === "slow") {
  process.stdout.write(`still loading, as process ${process.pid}\n`);
}

process.stdin.on("end", () => {
  process.exit(0);
});
process.stdin.resume();
