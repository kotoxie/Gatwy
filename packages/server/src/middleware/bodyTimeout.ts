import type { Request, Response, NextFunction, RequestHandler } from 'express';

// server.requestTimeout is raised to 2 h so a large SFTP upload from a slow client is not cut off
// (see index.ts). That setting is server-wide, so on its own it would also let ANY client, before
// authentication, hold a connection for 2 h by sending a body one byte at a time. This middleware
// restores the usual deadline for every request: a request whose body has not been fully received
// within REQUEST_BODY_TIMEOUT_MS is answered 408 and its connection closed. A route that streams a
// large body lifts the deadline with clearBodyTimeout(), only once its auth and access checks passed.

/** Same as Node's default server.requestTimeout. */
export const REQUEST_BODY_TIMEOUT_MS = 300_000;

const kTimer = Symbol('bodyTimeoutTimer');
type TimedRequest = Request & { [kTimer]?: NodeJS.Timeout };

export function bodyTimeout(timeoutMs = REQUEST_BODY_TIMEOUT_MS): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const timer = setTimeout(() => {
      // Body fully received (even if nobody read it), or the request is already gone: nothing to do.
      if (req.complete || req.destroyed) return;
      if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        res.status(408).json({ error: 'Request body timed out' });
      }
      req.socket.destroy();
    }, timeoutMs);
    timer.unref();
    (req as TimedRequest)[kTimer] = timer;
    // 'close' fires once the request is fully consumed or aborted. The timer is NOT cleared when the
    // response finishes: Node keeps draining an unread body after the response, and a client could
    // still trickle it in.
    req.once('close', () => clearTimeout(timer));
    next();
  };
}

/** Lifts the body deadline for this request. Call only after authentication and access checks. */
export function clearBodyTimeout(req: Request): void {
  const r = req as TimedRequest;
  clearTimeout(r[kTimer]);
  r[kTimer] = undefined;
}
