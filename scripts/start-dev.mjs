import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  backendDir,
  createRotatingLogWriter,
  isHealthyBackend,
  isPidAlive,
  isPortListening,
  logFile,
  metaFile,
  readMeta,
  readPort,
  writeMeta,
} from './dev-log.mjs';

async function run() {
  const port = readPort();
  if (await isPortListening(port)) {
    if (await isHealthyBackend(port)) {
      const meta = readMeta(metaFile);
      const hasLogFile = fs.existsSync(logFile);
      const managedAlive = Boolean(meta && meta.port === port && isPidAlive(meta.pid));

      console.log(`[lfc-backend] Healthy backend already running on http://127.0.0.1:${port}/api — reusing existing instance (no duplicate watcher started).`);
      if (hasLogFile && (managedAlive || !meta)) {
        console.log(`[lfc-backend] View live logs: npm run logs`);
        console.log(`[lfc-backend] Log file: ${logFile}`);
      } else {
        console.log(`[lfc-backend] Logs are not yet in ${logFile} (the running instance was started before file logging or outside start-dev.mjs).`);
        console.log(`[lfc-backend] Check the terminal/process that launched it, or restart it once via "npm run backend:dev" and view logs with "npm run logs".`);
      }
      return;
    }
    console.error(`[lfc-backend] Port ${port} is already occupied by an unhealthy or unrelated process. Free port ${port} and retry.`);
    process.exitCode = 1;
    return;
  }

  const nestBin = path.resolve(backendDir, '..', 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js');
  const fallbackBin = path.resolve(backendDir, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js');
  const bin = fs.existsSync(nestBin) ? nestBin : fallbackBin;

  const logWriter = createRotatingLogWriter({ filePath: logFile });
  logWriter.writeLine(`--- [lfc-backend] Starting NestJS watch mode on port ${port} at ${new Date().toISOString()} ---`);
  console.log(`[lfc-backend] Writing bounded rotating logs to ${logFile} (view anytime with: npm run logs)`);

  const child = spawn(process.execPath, [bin, 'start', '--watch'], {
    cwd: backendDir,
    stdio: ['inherit', 'pipe', 'pipe'],
    env: process.env,
  });

  if (child.pid) {
    writeMeta({
      pid: child.pid,
      port,
      logFile,
      startedAt: new Date().toISOString(),
    });
  }

  child.stdout?.on('data', (chunk) => {
    process.stdout.write(chunk);
    logWriter.write(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    process.stderr.write(chunk);
    logWriter.write(chunk);
  });

  function killTree() {
    if (!child.pid) return;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      /* already exited */
    }
  }

  process.on('SIGINT', () => {
    logWriter.writeLine(`--- [lfc-backend] Received SIGINT at ${new Date().toISOString()} ---`);
    killTree();
    process.exitCode = 130;
  });
  process.on('SIGTERM', () => {
    logWriter.writeLine(`--- [lfc-backend] Received SIGTERM at ${new Date().toISOString()} ---`);
    killTree();
    process.exitCode = 143;
  });
  child.on('exit', (code) => {
    logWriter.writeLine(`--- [lfc-backend] Watcher exited with code ${code ?? 0} at ${new Date().toISOString()} ---`);
    process.exitCode = code ?? 0;
  });
}

void run();
