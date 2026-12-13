// Give the sandbox its own ephemeral storage before any dashboard stores load.
for (const name of ["localStorage", "sessionStorage"]) {
  const data = new Map();
  Object.defineProperty(window, name, { value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
    key: index => [...data.keys()][index],
    get length() { return data.size; },
  } });
}
window.EventSource = class extends EventTarget { close() {} };
window.fetch = async () => Response.json({});
