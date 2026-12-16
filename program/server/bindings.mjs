// Vite aliases the Worker API to this module only for the Node build.
// Installed before loading the server bundle, shared by all lazy route chunks.
const runtime = globalThis[Symbol.for("liming.server.runtime")];
if (!runtime) throw new Error("Start the server using npm start");
export const env = runtime.env;
export const waitUntil = runtime.waitUntil;
