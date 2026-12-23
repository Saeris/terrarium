// Preloaded into `terrarium run` on Windows, where one process can't send another a signal without ending it outright: raises the signal it's told to, as the system would.

import process from "node:process";

process.on("message", (signal) => {
  process.emit(signal, signal);
});
// Hearing them mustn't be what keeps it running.
process.channel?.unref();
