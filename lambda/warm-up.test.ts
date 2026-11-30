// @vitest-environment node
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startWithWarmUp } from "./warm-up.ts";

type Handler = (request: http.IncomingMessage, response: http.ServerResponse) => void;

const open: { close: (callback?: () => void) => unknown; closeAllConnections?: () => void }[] = [];
afterEach(async () => {
  for (const server of open.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function listenApp(handler: Handler): Promise<number> {
  const server = http.createServer(handler);
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

const isOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("startWithWarmUp", () => {
  async function run(app: { handler?: Handler; port?: number }, options: { originSecret?: string | null; timeoutMs?: number } = {}) {
    const appPort = app.port ?? (await listenApp(app.handler!));
    const readyPort = await freePort();
    const logs: string[] = [];
    const started = performance.now();
    const promise = startWithWarmUp({ appPort, readyPort, originSecret: "originSecret" in options ? options.originSecret! : null, timeoutMs: options.timeoutMs ?? 5000, log: (line) => logs.push(line) });
    const result = promise.then((server) => {
      open.push(server);
      return { elapsed: performance.now() - started, logs };
    });
    return { readyPort, result };
  }

  it("opens the ready port only after the warm-up request is answered", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    const { readyPort, result } = await run({
      handler: (_request, response) => {
        reached = true;
        void gate.then(() => response.end("<html>login</html>"));
      },
    });
    while (!reached) await wait(5);
    expect(await isOpen(readyPort)).toBe(false);
    release();
    const { logs } = await result;
    expect(await isOpen(readyPort)).toBe(true);
    expect(logs.join("\n")).toContain("GET /login answered 200");
  });

  it.each([
    { name: "a secret is sent as x-origin-secret", originSecret: "s3cret-value", expected: "s3cret-value" },
    { name: "no secret sends no header", originSecret: null, expected: undefined },
  ])("asks for /login: $name", async ({ originSecret, expected }) => {
    const seen: { url?: string; method?: string; secret?: string | string[] }[] = [];
    const { result } = await run(
      {
        handler: (request, response) => {
          seen.push({ url: request.url, method: request.method, secret: request.headers["x-origin-secret"] });
          response.end("ok");
        },
      },
      { originSecret },
    );
    await result;
    expect(seen).toEqual([{ url: "/login", method: "GET", secret: expected }]);
  });

  it.each([
    { name: "the app answers 500", handler: ((_request, response) => response.writeHead(500).end("boom")) as Handler, expectedLog: "answered 500" },
    { name: "the connection is cut", handler: ((request) => request.socket.destroy()) as Handler, expectedLog: "did not finish" },
  ])("opens the ready port when the warm-up fails: $name", async ({ handler, expectedLog }) => {
    const { readyPort, result } = await run({ handler });
    const { logs } = await result;
    expect(await isOpen(readyPort)).toBe(true);
    expect(logs.join("\n")).toContain(expectedLog);
  });

  it.each([
    { name: "the app never answers", app: (): Promise<{ handler?: Handler; port?: number }> => Promise.resolve({ handler: () => {} }) },
    { name: "the app never listens", app: async () => ({ port: await freePort() }) },
  ])("opens the ready port at the time limit: $name", async ({ app }) => {
    const { readyPort, result } = await run(await app(), { timeoutMs: 300 });
    expect(await isOpen(readyPort)).toBe(false);
    const { elapsed, logs } = await result;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2000);
    expect(await isOpen(readyPort)).toBe(true);
    expect(logs.join("\n")).toContain("gave up after 300 ms");
  });

  it("opens the ready port promptly with a time limit of 0", async () => {
    const { readyPort, result } = await run({ handler: () => {} }, { timeoutMs: 0 });
    const { elapsed } = await result;
    expect(elapsed).toBeLessThan(2000);
    expect(await isOpen(readyPort)).toBe(true);
  });

  it("waits for an app that starts listening late", async () => {
    const appPort = await freePort();
    const { readyPort, result } = await run({ port: appPort });
    await wait(150);
    expect(await isOpen(readyPort)).toBe(false);
    const server = http.createServer((_request, response) => response.end("ok"));
    open.push(server);
    await new Promise<void>((resolve) => server.listen(appPort, "127.0.0.1", resolve));
    await result;
    expect(await isOpen(readyPort)).toBe(true);
  });
});
