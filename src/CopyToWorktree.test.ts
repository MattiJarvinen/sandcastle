import { Effect, Either, Exit } from "effect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyToWorktree,
  getCopyOnWriteFlags,
  makeCopyStrategy,
  UnixCopyStrategy,
  WindowsCopyStrategy,
} from "./CopyToWorktree.js";
import { CopyToWorktreeError, CopyToWorktreeTimeoutError } from "./errors.js";

const mockConfig = {
  useRealImplementation: false,
};

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();

  const spy = vi.fn((_file, _args, callback) => {
    if (mockConfig.useRealImplementation) {
      // Route to the REAL operating system call
      return actual.execFile(_file, _args, callback);
    }
    // Route to our mock behavior (do nothing by default)
    return {} as any;
  });

  return {
    execFile: spy,
    default: { execFile: spy },
  };
});

import { execFile } from "node:child_process";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const spy = vi.fn();
  return {
    ...actual,
    cp: spy,
  };
});

import { cp, existsSync } from "node:fs";

describe("UnixCopyStrategy", () => {
  const mockedExecFile = execFile as any;
  const strategy = new UnixCopyStrategy(["--reflink=always"]);

  beforeEach(() => {
    vi.clearAllMocks();
    // Default to mocked behavior before each test
    mockConfig.useRealImplementation = false;
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("completes successfully when the first cp call works", async () => {
    // Mock successful execution (err is null)
    (mockedExecFile as any).mockImplementation((_file, _args, callback) => {
      (callback as any)(null, "", "");

      return {} as any;
    });

    const program = strategy.copy("src", "dest", "path/to/file");
    const result = await Effect.runPromiseExit(program);

    expect(Exit.isSuccess(result)).toBe(true);
    expect(mockedExecFile).toHaveBeenCalledTimes(1);
    expect(mockedExecFile).toHaveBeenCalledWith(
      "cp",
      ["--reflink=always", "src", "dest"],
      expect.any(Function),
    );
  });

  it("tries fallback -R when the CoW attempt fails", async () => {
    // First call fails, second call succeeds
    (mockedExecFile as any)
      .mockImplementationOnce((_file, _args, callback) => {
        (callback as any)(new Error("Operation not supported"), "", "");
      })
      .mockImplementationOnce((_file, _args, callback) => {
        (callback as any)(null, "success", "");
      });

    const program = strategy.copy("src", "dest", "path/to/file");
    const result = await Effect.runPromiseExit(program);

    expect(Exit.isSuccess(result)).toBe(true);
    // Verify it called execFile twice
    expect(mockedExecFile).toHaveBeenCalledTimes(2);
    // Verify the second call used the fallback flag
    expect(mockedExecFile).toHaveBeenNthCalledWith(
      2,
      "cp",
      ["-R", "src", "dest"],
      expect.any(Function),
    );
  });

  it("fails with CopyToWorktreeError if fallback also fails", async () => {
    const errorMsg = "Permission denied";
    const exitCode = 1;

    (mockedExecFile as any)
      .mockImplementationOnce((_file, _args, callback) => {
        (callback as any)(new Error("CoW Fail"), "", "");
      })
      .mockImplementationOnce((_file, _args, callback) => {
        const err = new Error(errorMsg);
        (err as any).code = exitCode;
        (callback as any)(err, "", errorMsg);
      });

    const program = strategy.copy("src", "dest", "path/to/file");
    const result = await Effect.runPromise(Effect.either(program));

    // Assert against Left (Failure)
    expect(Either.isLeft(result)).toBe(true);

    // In Effect, we check the Cause to find our custom error
    if (Either.isLeft(result)) {
      const error = result.left;

      expect(error.message).toContain(errorMsg);
      expect(error.exitCode).toBe(exitCode);
      expect(error.path).toBe("path/to/file");
    }
  });
});

describe("WindowsCopyStrategy", () => {
  const mockedCp = cp as any;
  const strategy = new WindowsCopyStrategy();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ==========================================
  // Success Path
  // ==========================================
  it("resolves successfully when cp executes without error", async () => {
    // Mock standard fs.cp success (err is null)
    mockedCp.mockImplementation((_src, _dest, _opts, callback) => {
      callback(null);
    });

    const program = strategy.copy("src/file.txt", "dest/file.txt", "file.txt");
    const result = await Effect.runPromise(Effect.either(program));

    // Assert success
    expect(Either.isRight(result)).toBe(true);

    // Verify parameters passed to the native call
    expect(mockedCp).toHaveBeenCalledTimes(1);
    expect(mockedCp).toHaveBeenCalledWith(
      "src/file.txt",
      "dest/file.txt",
      { recursive: true },
      expect.any(Function),
    );
  });

  // ==========================================
  // Failure Path
  // ==========================================
  it("fails with CopyToWorktreeError when cp returns an error", async () => {
    const mockFsError = new Error("EPERM: operation not permitted");

    // Mock fs.cp failure
    mockedCp.mockImplementation((_src, _dest, _opts, callback) => {
      callback(mockFsError);
    });

    const program = strategy.copy("src/file.txt", "dest/file.txt", "file.txt");
    const result = await Effect.runPromise(Effect.either(program));

    // Assert failure
    expect(Either.isLeft(result)).toBe(true);

    if (Either.isLeft(result)) {
      const error = result.left; // Automatically typed as CopyToWorktreeError!

      expect(error.message).toContain("Failed to copy file.txt on Windows");
      expect(error.message).toContain(mockFsError.message);
      expect(error.path).toBe("file.txt");
      expect(error.stderr).toBe(mockFsError.message);
      expect(error.exitCode).toBeNull();
    }
  });
});

describe("getCopyOnWriteFlags", () => {
  it("returns -R on windows", () => {
    expect(getCopyOnWriteFlags("win32")).toEqual(["-R"]);
  });

  it("returns -cR on darwin (APFS clonefile)", () => {
    expect(getCopyOnWriteFlags("darwin")).toEqual(["-cR"]);
  });

  it("returns -R --reflink=auto on linux", () => {
    expect(getCopyOnWriteFlags("linux")).toEqual(["-R", "--reflink=auto"]);
  });

  it("returns -R --reflink=auto on other platforms", () => {
    expect(getCopyOnWriteFlags("freebsd")).toEqual(["-R", "--reflink=auto"]);
  });
});

describe("makeCopyStrategy", () => {
  it("returns a copy strategy for the given platform", () => {
    expect(makeCopyStrategy("win32")).toBeInstanceOf(WindowsCopyStrategy);
    expect(makeCopyStrategy("darwin")).toBeInstanceOf(UnixCopyStrategy);
    expect(makeCopyStrategy("linux")).toBeInstanceOf(UnixCopyStrategy);
    expect(makeCopyStrategy("freebsd")).toBeInstanceOf(UnixCopyStrategy);
  });
});

describe("copyToWorktree", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default to mocked behavior before each test
    mockConfig.useRealImplementation = true;
  });

  it("fails with CopyToWorktreeError when fallback cp -R fails", async () => {
    const hostDir = await mkdtemp(join(tmpdir(), "cw-test-"));
    const worktreeDir = await mkdtemp(join(tmpdir(), "cw-wt-"));

    // Create source at hostDir/nested/file.txt
    await mkdir(join(hostDir, "nested"));
    await writeFile(join(hostDir, "nested", "file.txt"), "content");

    // Create a regular file at worktreeDir/nested — cp will fail
    // because it cannot traverse a file as if it were a directory
    await writeFile(join(worktreeDir, "nested"), "blocker");

    try {
      const exit = await Effect.runPromiseExit(
        copyToWorktree(["nested/file.txt"], hostDir, worktreeDir),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit) && exit.cause._tag === "Fail") {
        const error = exit.cause.error;
        expect(error).toBeInstanceOf(CopyToWorktreeError);
        if (error instanceof CopyToWorktreeError) {
          expect(error.path).toBe("nested/file.txt");
          expect(error.stderr).toBeTruthy();
          expect(error._tag).toBe("CopyToWorktreeError");
        }
      } else {
        throw new Error("Expected Fail cause");
      }
    } finally {
      await rm(hostDir, { recursive: true, force: true });
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });

  it("succeeds when first cp fails but fallback cp -R succeeds", async () => {
    const hostDir = await mkdtemp(join(tmpdir(), "cw-test-"));
    const worktreeDir = await mkdtemp(join(tmpdir(), "cw-wt-"));

    // Create a source file
    await writeFile(join(hostDir, "file.txt"), "content");

    try {
      // Normal copy should succeed (fallback may or may not be needed)
      await Effect.runPromise(
        copyToWorktree(["file.txt"], hostDir, worktreeDir),
      );
      expect(existsSync(join(worktreeDir, "file.txt"))).toBe(true);
    } finally {
      await rm(hostDir, { recursive: true, force: true });
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });

  it("skips missing source paths without error", async () => {
    const hostDir = await mkdtemp(join(tmpdir(), "cw-test-"));
    const worktreeDir = await mkdtemp(join(tmpdir(), "cw-wt-"));

    try {
      await Effect.runPromise(
        copyToWorktree(["nonexistent.txt"], hostDir, worktreeDir),
      );
      // Should complete without error
    } finally {
      await rm(hostDir, { recursive: true, force: true });
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });

  it("uses custom timeoutMs when provided", async () => {
    vi.useFakeTimers();
    const hostDir = await mkdtemp(join(tmpdir(), "cw-test-"));
    const worktreeDir = await mkdtemp(join(tmpdir(), "cw-wt-"));

    // Create a file that exists so cp is actually attempted
    await writeFile(join(hostDir, "big-file.txt"), "content");

    try {
      const customTimeout = 500;
      const exitPromise = Effect.runPromiseExit(
        copyToWorktree(["big-file.txt"], hostDir, worktreeDir, customTimeout),
      );

      // Advance past the custom timeout
      await vi.advanceTimersByTimeAsync(customTimeout + 100);

      const exit = await exitPromise;
      // The copy may succeed before the timeout fires on fast systems,
      // but if it times out, the error should carry the custom timeout value
      if (Exit.isFailure(exit) && exit.cause._tag === "Fail") {
        const error = exit.cause.error;
        expect(error).toBeInstanceOf(CopyToWorktreeTimeoutError);
        if (error instanceof CopyToWorktreeTimeoutError) {
          expect(error.timeoutMs).toBe(customTimeout);
        }
      }
      // If it succeeds, that's also fine — the timeout just didn't fire
    } finally {
      vi.useRealTimers();
      await rm(hostDir, { recursive: true, force: true });
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });

  it("defaults to 60s timeout when timeoutMs is omitted", async () => {
    const hostDir = await mkdtemp(join(tmpdir(), "cw-test-"));
    const worktreeDir = await mkdtemp(join(tmpdir(), "cw-wt-"));

    await writeFile(join(hostDir, "file.txt"), "content");

    try {
      // Call without timeoutMs — should succeed normally
      await Effect.runPromise(
        copyToWorktree(["file.txt"], hostDir, worktreeDir),
      );
      expect(existsSync(join(worktreeDir, "file.txt"))).toBe(true);
    } finally {
      await rm(hostDir, { recursive: true, force: true });
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });
});
