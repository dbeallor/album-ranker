// Warm-up for the packaged server (ALBUM-90): Next.js listens before its handlers are loaded, so the first visitor
// would pay for Next's start and the first S3 load. This sends one `GET /login` through the normal path first, then
// opens a second loopback port that the Lambda Web Adapter's readiness check (AWS_LWA_READINESS_CHECK_PORT) watches.
// Erasable TypeScript only and relative imports with the .ts extension: Node runs this file as is (see server.ts).
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export type WarmUpOptions = {
  /** The port the Next.js server listens on. */
  appPort: number;
  /** The port to open, on 127.0.0.1, once the warm-up is over. */
  readyPort: number;
  /** Sent as `x-origin-secret`, so the password gate lets the request through; null sends none (a local run). */
  originSecret: string | null;
  /** The warm-up gives up after this long, whatever it is doing, and the ready port opens. */
  timeoutMs: number;
  log: (message: string) => void;
};

const HOST = "127.0.0.1";
const POLL_MS = 20;

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Waits for `port` to accept connections; rejects when `signal` aborts. */
async function waitForListening(port: number, signal: AbortSignal): Promise<void> {
  while (!(await canConnect(port))) await sleep(POLL_MS, undefined, { signal });
}

/** `GET /login`, the body read and thrown away. Resolves with the status code. */
function getLogin(port: number, originSecret: string | null, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers = originSecret === null ? {} : { "x-origin-secret": originSecret };
    const request = http.get({ host: HOST, port, path: "/login", headers, signal }, (response) => {
      response.on("error", reject);
      response.on("end", () => resolve(response.statusCode ?? 0));
      response.resume();
    });
    request.on("error", reject);
  });
}

/**
 * Warms the app, then opens the ready port. The port opens when the request succeeds, when it fails (so a broken S3
 * or database still gives the visitor the real error page) and at `timeoutMs` at the latest. Resolves with the ready
 * server once it listens; rejects only when the ready port can't be opened.
 */
export async function startWithWarmUp(options: WarmUpOptions): Promise<net.Server> {
  const { appPort, readyPort, originSecret, timeoutMs, log } = options;
  const started = performance.now();
  const elapsed = () => `${Math.round(performance.now() - started)} ms`;

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    await waitForListening(appPort, deadline.signal);
    const status = await getLogin(appPort, originSecret, deadline.signal);
    log(`[warm-up] GET /login answered ${status} after ${elapsed()}.`);
  } catch (error) {
    const reason = deadline.signal.aborted ? `gave up after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error);
    log(`[warm-up] GET /login did not finish (${reason}); opening the ready port anyway.`);
  } finally {
    clearTimeout(timer);
  }

  const ready = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    ready.once("error", reject);
    ready.listen(readyPort, HOST, resolve);
  });
  log(`[warm-up] Ready port ${readyPort} open after ${elapsed()}.`);
  return ready;
}
