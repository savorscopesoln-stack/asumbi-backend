/* Update 45: how long each API call takes, so slowness can be measured instead of guessed.
   - Every response carries "Server-Timing: app;dur=<ms>" (browser DevTools -> Network -> Timing shows it),
     so you can tell time spent on the server (and its database) from time spent on the internet.
   - Requests slower than SLOW_REQUEST_MS (default 3000) are logged once on Render: method, path (no query
     string, which can hold codes or tokens), status and milliseconds.
   SLOW_REQUEST_MS=0 turns the log off. */
function requestTiming(opts = {}) {
  const env = opts.env || process.env;
  const raw = env.SLOW_REQUEST_MS;
  const slowMs = raw === undefined || raw === "" ? 3000 : Number(raw);
  const log = opts.log || ((m) => console.warn(m));
  return function timing(req, res, next) {
    const start = process.hrtime.bigint();
    const ms = () => Number(process.hrtime.bigint() - start) / 1e6;
    const writeHead = res.writeHead;
    res.writeHead = function patchedWriteHead(...args) {
      try {
        if (!res.headersSent) res.setHeader("Server-Timing", `app;dur=${ms().toFixed(1)}`);
      } catch (_) { /* headers already gone: nothing to add */ }
      return writeHead.apply(this, args);
    };
    if (slowMs > 0) {
      res.on("finish", () => {
        const t = ms();
        if (t >= slowMs) log(`SLOW ${req.method} ${String(req.originalUrl || req.url || "").split("?")[0]} ${res.statusCode} ${Math.round(t)}ms`);
      });
    }
    next();
  };
}
module.exports = { requestTiming };
