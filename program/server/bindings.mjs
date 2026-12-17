// Vite aliases the Worker API to this module only for the Node build.
const key = Symbol.for("liming.server.runtime");
function runtime() {
  const active = globalThis[key];
  if (!active) throw new Error("Start the server using npm start");
  return active;
}

// Route modules outlive a server instance. Only the binding names are fixed
// for this build. Keep them enumerable for Object.entries(env), and resolve
// callbacks at call time because health checks can cache the function itself.
const bindings = {};
for (const name of Object.keys(runtime().env)) {
  if (typeof runtime().env[name] === "function") {
    bindings[name] = (...args) => runtime().env[name](...args);
  } else {
    Object.defineProperty(bindings, name, { enumerable: true, get: () => runtime().env[name] });
  }
}
export const env = Object.freeze(bindings);
export function waitUntil(work) {
  runtime().waitUntil(work);
}
