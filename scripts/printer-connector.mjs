/**
 * Lakhan Food Corner — Local Print Connector (runs on the restaurant PC/tablet).
 * Receives ESC/POS KOT payloads from the Admin web app and forwards them to:
 *  - LAN thermal printers via raw TCP (port 9100)
 *  - USB thermal printers via OS raw print spooler (CUPS `lp -o raw` on Linux/macOS, Win32 `winspool.drv` on Windows)
 *
 * Cloud servers (e.g. Render) never dial restaurant LAN/USB printers directly.
 * Run: `node backend/scripts/printer-connector.mjs`
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const DEFAULT_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://lakhan-food-corner.vercel.app',
  'https://frontend-alpha-five-15.vercel.app',
];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Sends raw ESC/POS bytes to a LAN/Ethernet thermal printer over TCP. */
export function sendToLanPrinter({ host, port, bytes, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const cleanHost = String(host || '').trim();
    const cleanPort = Number(port) || 9100;
    if (!cleanHost || /[\s\r\n]/.test(cleanHost)) {
      return reject(new Error('Invalid LAN printer host'));
    }
    if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
      return reject(new Error('Invalid LAN printer port'));
    }

    let settled = false;
    const socket = net.createConnection({ host: cleanHost, port: cleanPort });
    socket.setTimeout(timeoutMs);

    const finish = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };

    socket.on('connect', () => {
      socket.write(bytes, (err) => {
        if (err) return finish(err);
        socket.end(() => finish());
      });
    });
    socket.on('timeout', () => finish(new Error(`Timed out connecting to LAN printer ${cleanHost}:${cleanPort}`)));
    socket.on('error', (err) => finish(new Error(`LAN printer error (${cleanHost}:${cleanPort}): ${err.message}`)));
  });
}

/** Sends raw ESC/POS bytes to a locally attached USB printer queue. */
export async function sendToUsbPrinter({ deviceName, bytes }) {
  const name = String(deviceName || '').trim();
  if (!name || /["'`$&|;<>]/.test(name)) {
    throw new Error('Invalid USB printer queue/device name');
  }
  const tmpFile = path.join(os.tmpdir(), `lfc-kot-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  await fs.writeFile(tmpFile, bytes);
  try {
    if (process.platform === 'win32') {
      const ps = `
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public class DOCINFOW { [MarshalAs(UnmanagedType.LPWStr)] public string pDocName; [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile; [MarshalAs(UnmanagedType.LPWStr)] public string pDataType; }
  [DllImport("winspool.drv", EntryPoint="OpenPrinterW", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint="StartDocPrinterW", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOW di);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);
  public static void SendFile(string printer, string file) {
    byte[] data = System.IO.File.ReadAllBytes(file);
    IntPtr h; if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      DOCINFOW di = new DOCINFOW { pDocName = "Lakhan KOT", pDataType = "RAW" };
      if (!StartDocPrinter(h, 1, di)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        if (!StartPagePrinter(h)) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr ptr = Marshal.AllocCoTaskMem(data.Length);
        try {
          Marshal.Copy(data, 0, ptr, data.Length);
          int written;
          if (!WritePrinter(h, ptr, data.Length, out written) || written != data.Length) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeCoTaskMem(ptr); EndPagePrinter(h); }
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@
[RawPrinter]::SendFile($env:LFC_PRINTER_NAME, $env:LFC_KOT_FILE)
`;
      await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        env: { ...process.env, LFC_PRINTER_NAME: name, LFC_KOT_FILE: tmpFile },
        timeout: 10_000,
      });
    } else {
      await execFileAsync('lp', ['-d', name, '-o', 'raw', tmpFile], { timeout: 10_000 });
    }
  } finally {
    await fs.unlink(tmpFile).catch(() => undefined);
  }
}

/** Lists locally installed OS printers (Windows PowerShell Get-Printer / InstalledPrinters, or CUPS lpstat). */
export async function listSystemPrinters() {
  if (process.platform === 'win32') {
    const ps = `
$ErrorActionPreference = 'Stop'
if (Get-Command Get-Printer -ErrorAction SilentlyContinue) {
  $list = @(Get-Printer | Select-Object @{n='name';e={$_.Name}}, @{n='driverName';e={$_.DriverName}}, @{n='portName';e={$_.PortName}}, @{n='status';e={[string]$_.PrinterStatus}})
} else {
  Add-Type -AssemblyName System.Drawing
  $list = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object { @{ name = [string]$_; driverName = ''; portName = ''; status = 'Installed' } })
}
$list | ConvertTo-Json -Compress
`;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 10_000,
    });
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((p) => p && typeof p.name === 'string' && p.name.trim())
      .map((p) => ({
        name: String(p.name).trim(),
        driverName: String(p.driverName || '').trim(),
        portName: String(p.portName || '').trim(),
        status: String(p.status || 'Unknown').trim(),
      }));
  }

  const { stdout } = await execFileAsync('lpstat', ['-p'], { timeout: 10_000 }).catch(() => ({ stdout: '' }));
  return String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.match(/^printer\s+(\S+)\s+(.+)$/i))
    .filter(Boolean)
    .map((m) => ({
      name: m[1],
      driverName: '',
      portName: 'CUPS',
      status: m[2].trim(),
    }));
}

export function createConnectorServer({
  token = process.env.PRINTER_CONNECTOR_TOKEN ?? '',
  allowedOrigins = (process.env.PRINTER_CONNECTOR_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  lanSender = sendToLanPrinter,
  usbSender = sendToUsbPrinter,
  printersLister = listSystemPrinters,
} = {}) {
  const origins = allowedOrigins.length ? allowedOrigins : DEFAULT_ORIGINS;

  const isAuthorized = (req) => {
    if (!token) return true;
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const hdr = String(req.headers['x-connector-token'] || '').trim();
    const presented = auth || hdr;
    return Boolean(presented && safeEqual(presented, token));
  };

  const setCors = (req, res) => {
    const origin = req.headers.origin;
    if (origin && (origins.includes('*') || origins.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-connector-token');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  };

  const json = (res, status, data) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  };

  return http.createServer(async (req, res) => {
    setCors(req, res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        service: 'lfc-printer-connector',
        platform: process.platform,
        authRequired: Boolean(token),
        capabilities: {
          usb: true,
          lan: true,
          bluetooth: false,
          discovery: true,
        },
      });
    }

    if (req.method === 'GET' && url.pathname === '/printers') {
      if (!isAuthorized(req)) {
        return json(res, 401, { error: 'Unauthorized connector token' });
      }
      try {
        const printers = await printersLister();
        return json(res, 200, { ok: true, platform: process.platform, printers });
      } catch (err) {
        return json(res, 500, { error: err instanceof Error ? err.message : 'Failed to enumerate printers' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/print') {
      if (!isAuthorized(req)) {
        return json(res, 401, { error: 'Unauthorized connector token' });
      }

      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 262_144) {
          return json(res, 413, { error: 'Payload too large' });
        }
      }

      let body;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return json(res, 400, { error: 'Invalid JSON payload' });
      }

      const b64 = typeof body.escposBase64 === 'string' ? body.escposBase64.trim() : '';
      if (!b64) return json(res, 400, { error: 'escposBase64 is required' });
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length || bytes.length > 131_072) {
        return json(res, 400, { error: 'Invalid ESC/POS payload size' });
      }

      const connectionType = String(body.connectionType || '').toUpperCase();
      try {
        if (connectionType === 'LAN') {
          await lanSender({ host: body.lanHost, port: body.lanPort, bytes });
        } else if (connectionType === 'USB') {
          await usbSender({ deviceName: body.deviceName, bytes });
        } else if (connectionType === 'BLUETOOTH') {
          return json(res, 501, {
            error: 'Direct Bluetooth printing is not supported by the local connector. Use Android RawBT or pair as a system USB/LAN queue.',
          });
        } else {
          return json(res, 400, { error: `Unsupported connectionType: ${connectionType || 'missing'}` });
        }
        return json(res, 200, {
          ok: true,
          orderId: body.orderId ?? null,
          orderNo: body.orderNo ?? null,
          connectionType,
          bytesSent: bytes.length,
        });
      } catch (err) {
        return json(res, 502, { error: err instanceof Error ? err.message : 'Printer dispatch failed' });
      }
    }

    return json(res, 404, { error: 'Not found' });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const host = process.env.PRINTER_CONNECTOR_HOST || '127.0.0.1';
  const port = Number(process.env.PRINTER_CONNECTOR_PORT || 9100);
  const server = createConnectorServer();
  server.listen(port, host, () => {
    console.log(`Lakhan Local Print Connector listening on http://${host}:${port}`);
  });
}
