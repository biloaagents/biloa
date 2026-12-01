// Starts the LP agent: node dist/src/main.js <config.json>
import { lpFailed, runLp } from "./run.js";

const path = process.argv[2];
if (!path) lpFailed(new Error("usage: main.js <config.json>"));
runLp(path).catch(lpFailed);
