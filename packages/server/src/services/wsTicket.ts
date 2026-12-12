import { v4 as uuid } from 'uuid';

interface Ticket {
  userId: string;
  tokenHash: string;
  expiresAt: number;
}

const tickets = new Map<string, Ticket>();
const TICKET_TTL_MS = 30_000;

/**
 * The RDP client sends its ticket as a WebSocket subprotocol instead of in the URL, so it stays out of
 * access and proxy logs. It offers `gatwy.rdp` alongside; the server selects only that one, so the
 * ticket is never echoed back.
 */
export const RDP_SUBPROTOCOL = 'gatwy.rdp';
export const TICKET_SUBPROTOCOL_PREFIX = 'gatwy.ticket.';

/** The ticket offered in a Sec-WebSocket-Protocol header, or null. */
export function ticketFromSubprotocols(header: string | string[] | undefined): string | null {
  const values = Array.isArray(header) ? header : header ? [header] : [];
  for (const value of values) {
    for (const raw of value.split(',')) {
      const p = raw.trim();
      if (p.startsWith(TICKET_SUBPROTOCOL_PREFIX) && p.length > TICKET_SUBPROTOCOL_PREFIX.length) {
        return p.slice(TICKET_SUBPROTOCOL_PREFIX.length);
      }
    }
  }
  return null;
}

export function issueWsTicket(userId: string, tokenHash: string): string {
  const id = uuid();
  tickets.set(id, { userId, tokenHash, expiresAt: Date.now() + TICKET_TTL_MS });
  return id;
}

export function redeemWsTicket(id: string): { userId: string; tokenHash: string } | null {
  const ticket = tickets.get(id);
  if (!ticket) return null;
  // H8: check expiry before deleting to prevent race-condition double-consumption
  if (Date.now() > ticket.expiresAt) {
    tickets.delete(id);
    return null;
  }
  tickets.delete(id); // one-time use
  return { userId: ticket.userId, tokenHash: ticket.tokenHash };
}

// Clean up expired tickets
setInterval(() => {
  const now = Date.now();
  for (const [id, ticket] of tickets) {
    if (now > ticket.expiresAt) tickets.delete(id);
  }
}, 60_000).unref(); // cleanup only — must not keep the process (or a test run) alive
