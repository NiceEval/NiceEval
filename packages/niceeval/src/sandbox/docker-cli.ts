import { spawn } from "node:child_process";

/** Control-plane questions normally answer in milliseconds; this leaves room for a waking Docker Desktop. */
const DOCKER_QUERY_TIMEOUT_MS = 10_000;

/** The Docker CLI started but its daemon gave no answer, so nothing can be concluded about Docker's state. */
export class DockerUnresponsiveError extends Error {
  constructor(args: readonly string[]) {
    super(
      `Docker did not respond within ${DOCKER_QUERY_TIMEOUT_MS / 1_000}s (docker ${args.join(" ")}). Check that the Docker daemon is running.`,
    );
    this.name = "DockerUnresponsiveError";
  }
}

export interface DockerQueryResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs one short Docker CLI request and never waits longer than the query timeout.
 * SIGKILL is deliberate: a CLI blocked on the daemon socket holds no state worth a graceful stop.
 */
export function runDockerQuery(args: readonly string[]): Promise<DockerQueryResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // A wrapper's descendant can keep the pipes open, which would delay `close` and hold this process.
      child.stdout.destroy();
      child.stderr.destroy();
    }, DOCKER_QUERY_TIMEOUT_MS);
    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    // `exit` confirms that the killed process was reaped before the timeout is reported.
    child.on("exit", () => {
      if (timedOut) reject(new DockerUnresponsiveError(args));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!timedOut) resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
