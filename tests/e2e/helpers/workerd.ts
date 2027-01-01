import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./fake-carriers.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const WRANGLER_CLI = "wrangler/bin/wrangler.js";

async function wranglerVersion(cli: string): Promise<string | undefined> {
  try {
    const manifest = await readFile(path.join(cli, "../../package.json"), "utf8");
    return (JSON.parse(manifest) as { version: string }).version;
  } catch {
    return undefined;
  }
}

/**
 * Command that starts Wrangler 4: WRANGLER_CLI if set, then a local install, then the newest
 * copy in the npx cache. npx itself is the last resort. It can take minutes on a busy machine,
 * and it prefers a global install of any 4.x, whose workerd can be older than our
 * compatibility date.
 */
async function wranglerCommand(): Promise<string> {
  const run = (cli: string): string => `"${process.execPath}" "${cli}"`;
  if (process.env.WRANGLER_CLI) return run(process.env.WRANGLER_CLI);
  const local = path.join(REPO_ROOT, "node_modules", WRANGLER_CLI);
  if (await wranglerVersion(local)) return run(local);

  const npmCache =
    process.env.npm_config_cache ??
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "npm-cache")
      : path.join(homedir(), ".npm"));
  const npxCache = path.join(npmCache, "_npx");
  const cached: { cli: string; version: string }[] = [];
  for (const entry of await readdir(npxCache).catch(() => [])) {
    const cli = path.join(npxCache, entry, "node_modules", WRANGLER_CLI);
    const version = await wranglerVersion(cli);
    if (version?.startsWith("4.")) cached.push({ cli, version });
  }
  cached.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
  return cached[0] ? run(cached[0].cli) : "npx --yes wrangler@4";
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const hasExited = (child: ChildProcess): boolean =>
  child.pid === undefined || child.exitCode !== null || child.signalCode !== null;

/**
 * A shell starts Wrangler, which starts workerd, so the whole process tree has to go.
 * taskkill can take many seconds, so it only blocks this process when that process is exiting.
 */
function killTree(child: ChildProcess, exiting = false): void {
  if (hasExited(child)) return;
  if (process.platform === "win32") {
    const args = ["/PID", String(child.pid), "/T", "/F"];
    if (exiting) spawnSync("taskkill", args, { stdio: "ignore" });
    else spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {
    // Already gone
  }
}

/**
 * The deployable Worker, bundled by Wrangler and served by the real workerd runtime.
 *
 * Everything generated lives in a temporary directory. Its config is the repo's wrangler.toml
 * with an absolute entry point and test vars, so the compatibility date, bindings and
 * migrations under test are the ones that get deployed, and .dev.vars is never read.
 */
export class WorkerdServer {
  private child: ChildProcess | undefined;
  private output = "";
  private readonly onProcessExit = (): void => {
    if (this.child) killTree(this.child, true);
  };

  private constructor(
    private readonly dir: string,
    private readonly port: number
  ) {}

  static async create(vars: Record<string, string>): Promise<WorkerdServer> {
    const dir = await mkdtemp(path.join(tmpdir(), "operator-workerd-"));
    const server = new WorkerdServer(dir, await freePort());
    const repoConfig = await readFile(path.join(REPO_ROOT, "wrangler.toml"), "utf8");
    const main = path.join(REPO_ROOT, "src/runtimes/cloudflare/worker.ts");
    const config = repoConfig.replace(/^main = .*$/m, () => `main = ${JSON.stringify(main)}`);
    const varLines = Object.entries({ PUBLIC_BASE_URL: server.baseUrl, ...vars }).map(
      ([key, value]) => `${key} = ${JSON.stringify(value)}`
    );
    await writeFile(
      path.join(dir, "wrangler.toml"),
      `${config}\n[vars]\n${varLines.join("\n")}\n`
    );
    return server;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * Everything Wrangler and workerd have printed. Uncaught exceptions appear as
   * "[wrangler:error]" or "Uncaught", but workerd does not report unhandled rejections.
   */
  get logs(): string {
    return this.output;
  }

  async start(timeoutMs: number): Promise<void> {
    const args = [
      "dev",
      "--local",
      "--config wrangler.toml",
      "--ip 127.0.0.1",
      `--port ${this.port}`,
      "--inspector-port 0",
      "--persist-to state",
      "--show-interactive-dev-session=false",
    ];
    const child = spawn(`${await wranglerCommand()} ${args.join(" ")}`, {
      cwd: this.dir,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CI: "1",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: path.join(this.dir, "logs"),
      },
    });
    this.child = child;
    process.once("exit", this.onProcessExit);
    const collect = (chunk: Buffer): void => {
      this.output += chunk.toString("utf8");
    };
    child.stdout!.on("data", collect);
    child.stderr!.on("data", collect);

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (child.exitCode !== null) {
        throw new Error(`wrangler dev exited with code ${child.exitCode}:\n${this.output}`);
      }
      const ready = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2000) })
        .then((response) => response.ok)
        .catch(() => false);
      if (ready) return;
      if (Date.now() > deadline) {
        throw new Error(`workerd was not ready within ${timeoutMs} ms:\n${this.output}`);
      }
      await sleep(100);
    }
  }

  /** Kill the runtime without warning, as a crash would. Durable Object storage stays. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    process.off("exit", this.onProcessExit);
    // "close" also waits for the output pipes, which workerd holds open until it is gone.
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    if (!hasExited(child)) {
      killTree(child);
      await closed;
    }
  }

  async dispose(): Promise<void> {
    await this.kill();
    // Windows can hold file handles for a moment after a process ends.
    await rm(this.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }

  /** SQLite databases on disk, one per Durable Object that has ever been started. */
  async durableObjectDatabases(): Promise<string[]> {
    const entries = await readdir(path.join(this.dir, "state"), { recursive: true });
    return entries.filter((entry) => /[0-9a-f]{64}\.sqlite$/.test(entry)).sort();
  }
}
