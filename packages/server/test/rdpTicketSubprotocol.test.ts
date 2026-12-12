// The RDP client hands its one-time WebSocket ticket over as a subprotocol, keeping it out of the URL
// (and so out of access and proxy logs). These tests drive the real RDP proxy's handshake.
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-rdp-ticket-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'rdp-ticket-subprotocol-test-secret';

const { initDb, stopAutoSave } = await import('../src/db/index.js');
const { execute } = await import('../src/db/helpers.js');
const { issueWsTicket, ticketFromSubprotocols, RDP_SUBPROTOCOL, TICKET_SUBPROTOCOL_PREFIX } =
  await import('../src/services/wsTicket.js');
const { setupRdpProxy } = await import('../src/ws/rdpProxy.js');

const USER = 'u-rdp-ticket';
let server: http.Server;
let port: number;
const sockets: WebSocket[] = [];

interface Outcome { protocol: string; closeCode: number | null }

/** Open the proxy and report the negotiated subprotocol and any close code within `waitMs`. */
function attempt(query: string, protocols: string[] | undefined, waitMs = 400): Promise<Outcome> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp-raw?${query}`, protocols);
    sockets.push(ws);
    let closeCode: number | null = null;
    ws.on('close', (code) => { closeCode = code; });
    ws.on('error', () => { /* close follows */ });
    setTimeout(() => resolve({ protocol: ws.protocol, closeCode }), waitMs);
  });
}

before(async () => {
  await initDb();
  execute('INSERT INTO users (id, username, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?)',
    [USER, USER, 'x', USER, 'admin']);
  execute(`INSERT INTO connections (id, user_id, name, protocol, host, port) VALUES ('rdp-t', ?, 'rdp-t', 'rdp', '127.0.0.1', 1)`,
    [USER]);
  server = http.createServer();
  setupRdpProxy(server as never);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  sockets.forEach((s) => s.terminate());
  server.close();
  stopAutoSave();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('ticketFromSubprotocols', () => {
  it('finds the ticket among the offered subprotocols', () => {
    assert.equal(ticketFromSubprotocols(`${RDP_SUBPROTOCOL}, ${TICKET_SUBPROTOCOL_PREFIX}abc-123`), 'abc-123');
    assert.equal(ticketFromSubprotocols([RDP_SUBPROTOCOL, `${TICKET_SUBPROTOCOL_PREFIX}x`]), 'x');
  });

  it('returns null without one', () => {
    assert.equal(ticketFromSubprotocols(undefined), null);
    assert.equal(ticketFromSubprotocols(RDP_SUBPROTOCOL), null);
    assert.equal(ticketFromSubprotocols(TICKET_SUBPROTOCOL_PREFIX), null);
  });
});

describe('RDP proxy ticket over a subprotocol', () => {
  it('accepts a ticket offered as a subprotocol and selects only gatwy.rdp', async () => {
    const ticket = issueWsTicket(USER, 'token-1');
    const out = await attempt('connectionId=rdp-t', [RDP_SUBPROTOCOL, `${TICKET_SUBPROTOCOL_PREFIX}${ticket}`]);
    assert.equal(out.protocol, RDP_SUBPROTOCOL, 'the ticket must never be the selected protocol');
    assert.equal(out.closeCode, null, 'a valid ticket keeps the socket open, waiting for RDCleanPath');
  });

  it('refuses an unknown ticket', async () => {
    const out = await attempt('connectionId=rdp-t', [RDP_SUBPROTOCOL, `${TICKET_SUBPROTOCOL_PREFIX}not-a-ticket`]);
    assert.equal(out.closeCode, 4001);
  });

  it('refuses a ticket used twice', async () => {
    const ticket = issueWsTicket(USER, 'token-2');
    const protocols = [RDP_SUBPROTOCOL, `${TICKET_SUBPROTOCOL_PREFIX}${ticket}`];
    await attempt('connectionId=rdp-t', protocols);
    assert.equal((await attempt('connectionId=rdp-t', protocols)).closeCode, 4001);
  });

  it('still accepts the query parameter from pages loaded before the change', async () => {
    const ticket = issueWsTicket(USER, 'token-3');
    const out = await attempt(`connectionId=rdp-t&ticket=${ticket}`, undefined);
    assert.equal(out.closeCode, null);
  });

  it('refuses a connection with no ticket at all', async () => {
    assert.equal((await attempt('connectionId=rdp-t', [RDP_SUBPROTOCOL])).closeCode, 4001);
  });
});
