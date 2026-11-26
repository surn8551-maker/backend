import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const backendDir = path.resolve(__dirname, '..');
export const logDir = path.join(backendDir, 'logs');
export const logFile = path.join(logDir, 'backend-dev.log');
export const metaFile = path.join(logDir, 'backend-dev.meta.json');

// Bounded disk usage: at most 5 files * 2 MiB = 10 MiB total.
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const MAX_LOG_FILES = 5;

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

/** Reads configured backend port from env, backend/.env, or default 4000. */
export function readPort() {
  if (process.env.PORT && Number.isFinite(Number(process.env.PORT))) return Number(process.env.PORT);
  const envFile = path.join(backendDir, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^PORT\s*=\s*["']?(\d+)["']?/);
      if (m) return Number(m[1]);
    }
  }
  return 4000;
}

/** Checks whether a TCP port is accepting connections on host. */
export function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    const done = (up) => {
      sock.destroy();
      resolve(up);
    };
    sock.setTimeout(1000);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

/** Verifies the Lakhan Food Corner backend health endpoint responds with ok=true. */
export function isHealthyBackend(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 1500 }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(raw);
          resolve(res.statusCode === 200 && Boolean(data && data.ok === true));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** Returns true if a PID currently exists in the OS process table. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Reads metadata written by the last start-dev.mjs managed backend process. */
export function readMeta(targetMetaFile = metaFile) {
  try {
    if (!fs.existsSync(targetMetaFile)) return null;
    return JSON.parse(fs.readFileSync(targetMetaFile, 'utf8'));
  } catch {
    return null;
  }
}

/** Writes metadata describing the active start-dev.mjs backend process. */
export function writeMeta(meta, targetMetaFile = metaFile) {
  fs.mkdirSync(path.dirname(targetMetaFile), { recursive: true });
  fs.writeFileSync(targetMetaFile, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

function rotatedPath(baseFile, index) {
  const ext = path.extname(baseFile);
  const stem = ext ? baseFile.slice(0, -ext.length) : baseFile;
  return `${stem}.${index}${ext}`;
}

/**
 * Creates a synchronous, size-bounded rotating log writer.
 * Strips terminal ANSI sequences for clean file output while preserving disk bounds.
 */
export function createRotatingLogWriter({
  filePath = logFile,
  maxBytes = MAX_LOG_BYTES,
  maxFiles = MAX_LOG_FILES,
} = {}) {
  const safeMaxBytes = Math.max(1024, maxBytes);
  const safeMaxFiles = Math.max(1, maxFiles);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  let currentSize = 0;
  try {
    if (fs.existsSync(filePath)) currentSize = fs.statSync(filePath).size;
  } catch {
    currentSize = 0;
  }

  function rotate() {
    if (safeMaxFiles === 1) {
      fs.truncateSync(filePath, 0);
      currentSize = 0;
      return;
    }

    const oldest = rotatedPath(filePath, safeMaxFiles - 1);
    try {
      if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
    } catch {
      /* best-effort cleanup before shift */
    }

    for (let i = safeMaxFiles - 2; i >= 1; i -= 1) {
      const src = rotatedPath(filePath, i);
      const dst = rotatedPath(filePath, i + 1);
      if (!fs.existsSync(src)) continue;
      try {
        fs.renameSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
      }
    }

    if (fs.existsSync(filePath)) {
      const firstArchive = rotatedPath(filePath, 1);
      try {
        fs.renameSync(filePath, firstArchive);
      } catch {
        // Fallback when another reader temporarily blocks rename on Windows.
        fs.copyFileSync(filePath, firstArchive);
        fs.truncateSync(filePath, 0);
      }
    }
    currentSize = 0;
  }

  function write(chunk) {
    const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const clean = raw.replace(ANSI_ESCAPE_RE, '');
    if (!clean) return;

    let buf = Buffer.from(clean, 'utf8');
    if (buf.byteLength > safeMaxBytes) {
      if (currentSize > 0) rotate();
      buf = buf.subarray(buf.byteLength - safeMaxBytes);
    } else if (currentSize + buf.byteLength > safeMaxBytes && currentSize > 0) {
      rotate();
    }

    fs.appendFileSync(filePath, buf);
    currentSize += buf.byteLength;
  }

  function writeLine(line) {
    write(`${line}\n`);
  }

  return { filePath, write, writeLine, rotate, getSize: () => currentSize };
}
