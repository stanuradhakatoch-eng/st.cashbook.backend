// Express 4 does not catch errors from async handlers: a rejected promise
// becomes an unhandled rejection, and Node then stops the whole process.
// This patch forwards those rejections to Express's error handler, so one bad
// request returns a 500 instead of taking the server down. Load it before any
// router is created. (Express 5 does this natively.)
const Layer = require('express/lib/router/layer');

if (!Layer.prototype.__asyncPatched) {
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // error-handling middleware, skipped here as in Express
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (err) {
      next(err);
    }
  };
  Layer.prototype.__asyncPatched = true;
}
