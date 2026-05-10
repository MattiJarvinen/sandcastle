import { Effect } from "effect";
import { execFile } from "node:child_process";
import { cp, existsSync } from "node:fs";
import { join } from "node:path";
import {
  CopyToWorktreeError,
  CopyToWorktreeTimeoutError,
  withTimeout,
} from "./errors.js";

const COPY_TO_WORKTREE_TIMEOUT_MS = 60_000;

export interface CopyStrategy {
  copy(
    src: string,
    dest: string,
    relativePath: string,
  ): Effect.Effect<void, CopyToWorktreeError>;
}

export class UnixCopyStrategy implements CopyStrategy {
  constructor(private readonly cowFlags: string[]) {}

  copy(src: string, dest: string, relativePath: string) {
    return Effect.async<void, CopyToWorktreeError>((resume) => {
      execFile("cp", [...this.cowFlags, src, dest], (error) => {
        if (!error) {
          resume(Effect.succeed(undefined));
          return;
        }

        execFile("cp", ["-R", src, dest], (fallbackError, _, stderr) => {
          if (fallbackError) {
            resume(
              Effect.fail(
                new CopyToWorktreeError({
                  message: `Failed to copy ${relativePath}: ${stderr || fallbackError.message}`,
                  path: relativePath,
                  stderr: stderr || fallbackError.message,
                  exitCode:
                    typeof fallbackError.code === "number"
                      ? fallbackError.code
                      : null,
                }),
              ),
            );
          } else {
            resume(Effect.succeed(undefined));
          }
        });
      });
    });
  }
}

export class WindowsCopyStrategy implements CopyStrategy {
  copy(src: string, dest: string, relativePath: string) {
    return Effect.async<void, CopyToWorktreeError>((resume) => {
      cp(src, dest, { recursive: true }, (error) => {
        if (!error) {
          resume(Effect.succeed(undefined));
          return;
        }
        resume(
          Effect.fail(
            new CopyToWorktreeError({
              message: `Failed to copy ${relativePath} on Windows: ${error.message}`,
              path: relativePath,
              stderr: error.message,
              exitCode: null,
            }),
          ),
        );
      });
    });
  }
}

export const makeCopyStrategy = (platform: string): CopyStrategy => {
  if (platform === "win32") {
    return new WindowsCopyStrategy();
  }
  return new UnixCopyStrategy(getCopyOnWriteFlags(platform));
};

/**
 * Returns cp flags for copy-on-write support:
 * - macOS (darwin): `-cR` uses APFS clonefile
 * - Other (Linux, etc.): `-R --reflink=auto` uses GNU coreutils reflink
 */
export const getCopyOnWriteFlags = (platform: string): string[] => {
  if (platform === "win32") {
    return ["-R"];
  }

  return platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];
};

/**
 * Copy files and directories from the host repo root to the worktree root,
 * using copy-on-write when the filesystem supports it.
 * Missing paths are silently skipped.
 */
export const copyToWorktree = (
  paths: string[],
  hostRepoDir: string,
  worktreePath: string,
  timeoutMs?: number,
): Effect.Effect<void, CopyToWorktreeTimeoutError | CopyToWorktreeError> => {
  const effectiveTimeout = timeoutMs ?? COPY_TO_WORKTREE_TIMEOUT_MS;
  const strategy = makeCopyStrategy(process.platform);

  return Effect.gen(function* () {
    for (const relativePath of paths) {
      const src = join(hostRepoDir, relativePath);
      if (!existsSync(src)) {
        continue;
      }
      const dest = join(worktreePath, relativePath);
      yield* strategy.copy(src, dest, relativePath);
    }
  }).pipe(
    withTimeout(
      effectiveTimeout,
      () =>
        new CopyToWorktreeTimeoutError({
          message: `Copying files to worktree timed out after ${effectiveTimeout}ms`,
          timeoutMs: effectiveTimeout,
          paths,
        }),
    ),
  );
};
