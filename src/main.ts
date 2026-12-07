/** `node src/main.ts`: run hollow from the command line. */

import { main } from "./cli.ts";

process.exitCode = await main();
// Anything still open (a keep-alive socket, a stray timer) must not keep a finished hollow running.
setTimeout(() => process.exit(), 500).unref();
