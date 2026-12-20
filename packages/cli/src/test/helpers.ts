/**
 * Test harness for CLI command tests (docs/specs/testcases/cli.md).
 * Runs the bundled CLI (built by global-setup.ts) as a subprocess against
 * mock HTTP servers on localhost:
 *   - consumer API commands: config endpoint points at the mock server
 *   - setup / deploy: PULSE_CLOUDFLARE_API / PULSE_DEPLOY_ENDPOINT overrides
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    cliPath: string;
  }
}

// --- Mock HTTP server ---

export type MockRequest = {
  method: string;
  path: string;
  url: URL;
  headers: IncomingMessage["headers"];
  body: string;
};

export type MockResponse = {
  disconnect?: boolean;
  status?: number;
  /** Serialized as JSON unless it is already a string */
  body?: unknown;
  headers?: Record<string, string>;
};

export type MockHandler = (req: MockRequest) => MockResponse | Promise<MockResponse>;

export type MockServer = {
  url: string;
  /** Every request received, in order */
  requests: MockRequest[];
  setHandler: (handler: MockHandler) => void;
  close: () => Promise<void>;
};

export const startMockServer = async (
  handler: MockHandler,
  // Bind to a fixed port (0 = random) so a test can restart a server on the
  // same port to simulate a connection recovering after a transient outage.
  port = 0,
): Promise<MockServer> => {
  let current = handler;
  const requests: MockRequest[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const mockReq: MockRequest = {
        method: req.method ?? "GET",
        path: url.pathname,
        url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf-8"),
      };
      requests.push(mockReq);
      void Promise.resolve(current(mockReq)).then((mockRes) => {
        if (mockRes.disconnect) {
          res.destroy();
          return;
        }
        const body =
          typeof mockRes.body === "string" ? mockRes.body : JSON.stringify(mockRes.body ?? {});
        res.writeHead(mockRes.status ?? 200, {
          "Content-Type": "application/json",
          ...mockRes.headers,
        });
        res.end(body);
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("failed to bind mock server");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler: (handler_) => {
      current = handler_;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
};

// --- Temporary config dir (PULSE_CONFIG_DIR) ---

export type TestConfigDir = {
  configDir: string;
  cleanup: () => Promise<void>;
};

/** Creates a config dir with one profile (written to `current`) */
export const makeConfigDir = async (
  profileName: string,
  config: Record<string, unknown>,
): Promise<TestConfigDir> => {
  const configDir = await mkdtemp(join(tmpdir(), "pulse-config-"));
  const profileDir = join(configDir, "profiles", profileName);
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, "config.json"), JSON.stringify(config, null, 2) + "\n");
  await writeFile(join(configDir, "current"), profileName);
  return { configDir, cleanup: () => rm(configDir, { recursive: true, force: true }) };
};

/** Creates an empty config dir (no profiles, no current) for error-path tests */
export const makeEmptyConfigDir = async (): Promise<TestConfigDir> => {
  const configDir = await mkdtemp(join(tmpdir(), "pulse-config-"));
  return { configDir, cleanup: () => rm(configDir, { recursive: true, force: true }) };
};

/** Minimal valid consumer config pointing at a mock API server */
export const consumerConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-test",
  endpoint,
  credential: "test-credential",
  inbox: "default",
});

// --- Running the CLI ---

export type CliResult = { code: number | null; stdout: string; stderr: string };

// Strip host PULSE_* / CLOUDFLARE_* vars so tests are hermetic
const cleanEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("PULSE_") || key.startsWith("CLOUDFLARE_")) continue;
    env[key] = value;
  }
  return env;
};

export const spawnCli = (
  args: string[],
  env: Record<string, string>,
): ChildProcessWithoutNullStreams => {
  return spawn(process.execPath, [inject("cliPath"), ...args], {
    env: { ...cleanEnv(), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
};

/** Runs the CLI to completion and returns exit code + captured output */
export const runCli = (
  args: string[],
  options: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {},
): Promise<CliResult> => {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    const child = spawnCli(args, options.env ?? {});
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI did not exit within ${timeoutMs}ms: pulse ${args.join(" ")}`));
    }, timeoutMs);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
};

// --- Line-oriented stream collection (for `pulse listen`) ---

export type LineCollector = {
  lines: string[];
  waitFor: (predicate: (line: string) => boolean, timeoutMs?: number) => Promise<string>;
};

export const collectLines = (stream: NodeJS.ReadableStream): LineCollector => {
  const lines: string[] = [];
  const waiters: Array<{ predicate: (line: string) => boolean; resolve: (line: string) => void }> =
    [];
  let buffer = "";

  stream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    for (const line of parts) {
      lines.push(line);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!;
        if (waiter.predicate(line)) {
          waiters.splice(i, 1);
          waiter.resolve(line);
        }
      }
    }
  });

  const waitFor = (predicate: (line: string) => boolean, timeoutMs = 5_000): Promise<string> => {
    const existing = lines.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for line (collected: ${lines.length})`));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
      });
    });
  };

  return { lines, waitFor };
};

/** Kills a spawned CLI and waits for it to exit */
export const stopCli = (child: ChildProcessWithoutNullStreams): Promise<void> => {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("close", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
  });
};
