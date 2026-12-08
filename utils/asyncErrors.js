/* Bug hunt (update 37): async route errors must never crash the server.

   Express 4 does not catch a rejected promise from an `async (req, res) => {}` handler. The request
   hangs, and on Node 15+ the unhandled rejection EXITS THE PROCESS: one bad request (or a database
   timeout in a handler without try/catch) restarted the API for every school, mid-exam included.

   install(express) makes every route handler and middleware pass a rejected promise to next(err),
   like the express-async-errors package does, so the normal error handlers answer with a 500.
   Error handlers (4 arguments) are left alone. Safe to call more than once. */
function install(express) {
  let Layer;
  try { Layer = require("express/lib/router/layer"); } catch { return false; } // Express 5 handles this itself
  if (!Layer || Layer.prototype.__doravoAsyncSafe) return true;
  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (typeof fn !== "function" || fn.length > 3) return original.call(this, req, res, next);
    try {
      const out = fn(req, res, next);
      if (out && typeof out.then === "function" && typeof out.catch === "function") {
        out.catch((err) => next(err || new Error("Route promise rejected")));
      }
      return out;
    } catch (err) {
      return next(err);
    }
  };
  Layer.prototype.__doravoAsyncSafe = true;
  void express;
  return true;
}

/* The last error handler: plain JSON, never a stack trace, and nothing if the answer already started. */
function finalErrorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  console.error(`UNHANDLED ROUTE ERROR ${req.method} ${req.originalUrl}:`, err && err.stack ? err.stack : err);
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  const status = Number(err && (err.status || err.statusCode));
  const code = status >= 400 && status < 600 ? status : 500;
  res.status(code).json({ message: code === 500 ? "Something went wrong on the server. Please try again." : String(err.message || "Request failed") });
}

/* Background work (schedulers, hooks) that rejects is logged, not fatal. */
function guardProcess(proc = process) {
  if (proc.__doravoRejectionGuard) return;
  proc.__doravoRejectionGuard = true;
  proc.on("unhandledRejection", (reason) => {
    console.error("UNHANDLED REJECTION (kept running):", reason && reason.stack ? reason.stack : reason);
  });
}

module.exports = { install, finalErrorHandler, guardProcess };
