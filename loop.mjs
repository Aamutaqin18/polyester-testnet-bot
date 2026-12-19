// Background loop: run one bot cycle every 30 minutes in the background.
// Writes heartbeat.json after every attempt so a watchdog can check liveness.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const heartbeatPath = path.join(here, 'heartbeat.json');
const logPath = path.join(here, 'loop.log');
const INTERVAL_MS = 30 * 60 * 1000;

const stamp = () => new Date().toISOString();
function heartbeat(status, detail) {
  fs.writeFileSync(heartbeatPath, JSON.stringify({ ts: stamp(), status, detail: detail ?? null }, null, 2));
}
function appendLog(text) {
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2_000_000) fs.renameSync(logPath, logPath + '.1');
  } catch { /* ignore */ }
  fs.appendFileSync(logPath, text);
}

let running = false;
function runCycle() {
  if (running) return;
  running = true;
  const child = spawn(process.execPath, [path.join(here, 'bot.mjs'), 'cycle'], { cwd: here });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 5 * 60 * 1000);
  child.on('close', (code) => {
    clearTimeout(killer);
    running = false;
    appendLog(`\n[${stamp()}] cycle exit=${code}\n${out}${err ? 'STDERR:\n' + err : ''}`);
    heartbeat(code === 0 ? 'ok' : 'error', code === 0 ? null : (err || out).slice(-500));
  });
  child.on('error', (e) => {
    clearTimeout(killer);
    running = false;
    appendLog(`\n[${stamp()}] spawn error: ${e.message}\n`);
    heartbeat('error', e.message);
  });
}

heartbeat('starting');
runCycle();
setInterval(runCycle, INTERVAL_MS);
