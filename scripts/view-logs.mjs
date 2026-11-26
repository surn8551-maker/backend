import fs from 'node:fs';
import {
  isHealthyBackend,
  isPidAlive,
  isPortListening,
  logFile,
  metaFile,
  readMeta,
  readPort,
} from './dev-log.mjs';

const DEFAULT_TAIL_LINES = 100;
const POLL_INTERVAL_MS = 250;
const INITIAL_TAIL_MAX_BYTES = 256 * 1024;

function parseArgs(argv) {
  let lines = DEFAULT_TAIL_LINES;
  let follow = true;
  let filePath = logFile;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once' || arg === '--no-follow') {
      follow = false;
    } else if (arg === '--lines' || arg === '-n') {
      const next = Number(argv[i + 1]);
      if (Number.isInteger(next) && next >= 0) {
        lines = next;
        i += 1;
      }
    } else if (arg.startsWith('--lines=')) {
      const next = Number(arg.slice('--lines='.length));
      if (Number.isInteger(next) && next >= 0) lines = next;
    } else if (arg === '--file' && argv[i + 1]) {
      filePath = argv[i + 1];
      i += 1;
    }
  }
  return { lines, follow, filePath };
}

function readRange(filePath, start, end) {
  const length = end - start;
  if (length <= 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readTail(filePath, lineCount) {
  const stat = fs.statSync(filePath);
  if (stat.size === 0 || lineCount === 0) return { text: '', offset: stat.size };
  const start = Math.max(0, stat.size - INITIAL_TAIL_MAX_BYTES);
  const chunk = readRange(filePath, start, stat.size);
  const lines = chunk.split(/\r?\n/);
  // Discard partial first line when reading from a mid-file byte offset.
  if (start > 0 && lines.length > 1) lines.shift();
  const tail = lines.slice(-lineCount).join('\n');
  return { text: tail, offset: stat.size };
}

async function main() {
  const { lines, follow, filePath } = parseArgs(process.argv.slice(2));
  const port = readPort();
  const meta = readMeta(metaFile);

  let offset = 0;
  let announcedMissing = false;

  if (fs.existsSync(filePath)) {
    const initial = readTail(filePath, lines);
    offset = initial.offset;
    console.log(`[lfc-logs] Viewing ${filePath}${follow ? ' (live follow — press Ctrl+C to stop)' : ''}`);
    if (initial.text) {
      process.stdout.write(initial.text.endsWith('\n') ? initial.text : `${initial.text}\n`);
    } else {
      console.log('[lfc-logs] Log file is currently empty.');
    }
  } else {
    announcedMissing = true;
    console.log(`[lfc-logs] Log file not found yet: ${filePath}`);
    if ((await isPortListening(port)) && (await isHealthyBackend(port))) {
      const managedAlive = meta && isPidAlive(meta.pid);
      if (!managedAlive) {
        console.log(
          `[lfc-logs] Note: a healthy backend is already running on http://127.0.0.1:${port}/api, but it was started outside the rotating file logger.`,
        );
        console.log('[lfc-logs] Check the terminal/process that started it, or restart it once with "npm run backend:dev" to write logs here.');
      }
    }
    if (!follow) return;
    console.log('[lfc-logs] Waiting for backend logs... Press Ctrl+C to stop.');
  }

  if (!follow) return;

  let stopping = false;
  const timer = setInterval(() => {
    if (stopping) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const stat = fs.statSync(filePath);
      if (announcedMissing) {
        announcedMissing = false;
        console.log(`[lfc-logs] Connected to ${filePath}`);
        offset = 0;
      }
      // Handle log rotation or truncation cleanly by resetting the read offset.
      if (stat.size < offset) {
        offset = 0;
      }
      if (stat.size > offset) {
        const delta = readRange(filePath, offset, stat.size);
        offset = stat.size;
        if (delta) process.stdout.write(delta);
      }
    } catch {
      /* transient read lock during rotation; retry on next poll */
    }
  }, POLL_INTERVAL_MS);

  const stop = () => {
    stopping = true;
    clearInterval(timer);
    process.exitCode = 0;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
