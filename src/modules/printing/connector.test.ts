import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createConnectorServer } from '../../../scripts/printer-connector.mjs';

function invoke(
  server: ReturnType<typeof createConnectorServer>,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: unknown,
) {
  return new Promise<{ status: number; headers: Record<string, string>; json: any }>((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : '';
    const req = Readable.from(raw ? [Buffer.from(raw)] : []) as any;
    req.method = method;
    req.url = url;
    req.headers = { 'content-type': 'application/json', ...headers };

    const res = new EventEmitter() as any;
    res.statusCode = 200;
    const hdrs: Record<string, string> = {};
    const chunks: Buffer[] = [];
    res.setHeader = (k: string, v: string) => {
      hdrs[k.toLowerCase()] = v;
      return res;
    };
    res.getHeader = (k: string) => hdrs[k.toLowerCase()];
    res.end = (chunk?: any) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve({ status: res.statusCode, headers: hdrs, json: text ? JSON.parse(text) : null });
      } catch (e) {
        reject(e);
      }
      return res;
    };

    server.emit('request', req, res);
  });
}

describe('Local Print Connector (USB / LAN)', () => {
  it('verifies /health, enforces token auth, dispatches LAN/USB ESC/POS bytes, and returns 501 for Bluetooth', async () => {
    const lanSender = vi.fn(async () => {});
    const usbSender = vi.fn(async () => {});
    const printersLister = vi.fn(async () => [
      { name: 'EPSON_TM_T82', driverName: 'Generic / Text Only', portName: 'USB001', status: 'Normal' },
    ]);
    const server = createConnectorServer({ token: 'secret_123', lanSender, usbSender, printersLister });

    const health = await invoke(server, 'GET', '/health');
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      ok: true,
      service: 'lfc-printer-connector',
      authRequired: true,
      capabilities: { usb: true, lan: true, bluetooth: false, discovery: true },
    });

    // Rejects unauthorized /printers
    const unauthPrinters = await invoke(server, 'GET', '/printers');
    expect(unauthPrinters.status).toBe(401);

    // Lists installed printers when authorized
    const printersOk = await invoke(server, 'GET', '/printers', { authorization: 'Bearer secret_123' });
    expect(printersOk.status).toBe(200);
    expect(printersOk.json.printers).toEqual([
      { name: 'EPSON_TM_T82', driverName: 'Generic / Text Only', portName: 'USB001', status: 'Normal' },
    ]);

    // Allows HTTPS Admin origin -> localhost Private Network Access preflight
    const preflight = await invoke(server, 'OPTIONS', '/print', {
      origin: 'https://lakhan-food-corner.vercel.app',
      'access-control-request-private-network': 'true',
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://lakhan-food-corner.vercel.app');
    expect(preflight.headers['access-control-allow-private-network']).toBe('true');

    // Rejects unauthorized /print
    const unauth = await invoke(server, 'POST', '/print', {}, {
      connectionType: 'LAN',
      lanHost: '192.168.1.100',
      lanPort: 9100,
      escposBase64: Buffer.from('KOT').toString('base64'),
    });
    expect(unauth.status).toBe(401);

    // Dispatches LAN ESC/POS bytes when authorized
    const lanOk = await invoke(
      server,
      'POST',
      '/print',
      { authorization: 'Bearer secret_123' },
      {
        orderId: 'ord_1',
        orderNo: 42,
        connectionType: 'LAN',
        lanHost: '192.168.1.100',
        lanPort: 9100,
        escposBase64: Buffer.from('KOT #42\n').toString('base64'),
      },
    );
    expect(lanOk.status).toBe(200);
    expect(lanSender).toHaveBeenCalledWith({
      host: '192.168.1.100',
      port: 9100,
      bytes: Buffer.from('KOT #42\n'),
    });

    // Dispatches USB ESC/POS bytes when authorized
    const usbOk = await invoke(
      server,
      'POST',
      '/print',
      { 'x-connector-token': 'secret_123' },
      {
        orderId: 'ord_2',
        orderNo: 43,
        connectionType: 'USB',
        deviceName: 'EPSON_TM_T82',
        escposBase64: Buffer.from('KOT #43\n').toString('base64'),
      },
    );
    expect(usbOk.status).toBe(200);
    expect(usbSender).toHaveBeenCalledWith({
      deviceName: 'EPSON_TM_T82',
      bytes: Buffer.from('KOT #43\n'),
    });

    // Rejects unsupported direct Bluetooth with 501
    const bt = await invoke(
      server,
      'POST',
      '/print',
      { authorization: 'Bearer secret_123' },
      {
        connectionType: 'BLUETOOTH',
        deviceName: '00:11:22:33:44:55',
        escposBase64: Buffer.from('KOT').toString('base64'),
      },
    );
    expect(bt.status).toBe(501);
  });
});
