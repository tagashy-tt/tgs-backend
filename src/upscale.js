// Image upscaling: Real-ESRGAN (compact ONNX models) on CPU through Python + ONNX Runtime, with a small queue.
import { spawn } from 'node:child_process';
import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODELS = { general: path.join(ROOT, 'models', 'general-x4.onnx'), anime: path.join(ROOT, 'models', 'anime-x4.onnx') };
const MAX_PARALLEL = Math.max(1, Number(process.env.UPSCALE_PARALLEL) || 2);
const MAX_QUEUE = Math.max(1, Number(process.env.UPSCALE_QUEUE) || 12);
const THREADS = Math.max(1, Number(process.env.UPSCALE_THREADS) || Math.floor(cpus().length / MAX_PARALLEL) || 1);
const TIMEOUT_MS = Math.max(20, Number(process.env.UPSCALE_TIMEOUT_SEC) || 240) * 1000;
const TMP = path.join(process.env.TEMP_DIR || tmpdir(), 'tays-upscale');
const PY = process.env.PYTHON || 'python3';
const EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

let running = 0;
const waiting = [];
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

function slot() {
  return new Promise((resolve, reject) => {
    if (running < MAX_PARALLEL) { running++; return resolve(); }
    if (waiting.length >= MAX_QUEUE) return reject(err(503, 'The server is busy, try again in a minute', 'busy'));
    waiting.push(resolve);
  });
}
function release() { const next = waiting.shift(); if (next) next(); else running--; }

export const upscaleStats = () => ({ running, waiting: waiting.length, parallel: MAX_PARALLEL, threads: THREADS });

/** buf: original image. opts: { model: 'general'|'anime', scale: 2|4, format: 'png'|'jpg'|'webp', maxMp } → { buf, mime } */
export async function upscaleImage(buf, opts = {}) {
  const model = MODELS[opts.model] ? opts.model : 'general';
  const scale = Number(opts.scale) === 4 ? 4 : 2;
  const fmt = EXT[String(opts.format || 'png').toLowerCase()] || 'png';
  await slot();
  await mkdir(TMP, { recursive: true });
  const id = crypto.randomBytes(8).toString('hex');
  const src = path.join(TMP, `${id}.in`);
  const dst = path.join(TMP, `${id}.${fmt}`);
  try {
    await writeFile(src, buf);
    await new Promise((resolve, reject) => {
      const p = spawn(PY, [path.join(ROOT, 'tools', 'upscale.py'), src, dst, MODELS[model], '--scale', String(scale), '--threads', String(THREADS), '--fmt', fmt, '--max-mp', String(opts.maxMp || 2)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(err(504, 'The image took too long to process', 'timeout')); }, TIMEOUT_MS);
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve();
        if (code === 2) return reject(err(415, 'That file is not a valid image', 'bad_image'));
        if (code === 3) return reject(err(413, `Image too large for your plan (${stderr.trim()})`, 'too_large'));
        console.error('[upscale] python failed:', stderr.trim());
        reject(err(500, 'Could not process the image', 'upscale_failed'));
      });
    });
    return { buf: await readFile(dst), mime: MIME[fmt] };
  } finally {
    release();
    unlink(src).catch(() => {});
    unlink(dst).catch(() => {});
  }
}
