import { expect, it, beforeEach, afterEach } from "vitest";
import type * as FsPromises from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Use a temporary directory for tests (swapped in via the PULSE_CONFIG_DIR env var)
let testDir: string;

// The config module is cached in the module cache, so
// set PULSE_CONFIG_DIR first and then dynamically re-import it

const importConfig = async () => {
  // vitest is ESM, and vi.resetModules can clear the cache.
  // Instead, call the functions with PULSE_CONFIG_DIR set.
  // config.ts evaluates process.env["PULSE_CONFIG_DIR"] at module load time,
  // so the module must be re-evaluated via dynamic import.
  // Re-import using vitest's vi.resetModules().
  const { vi } = await import("vitest");
  vi.resetModules();
  return import("./config.js");
};

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), "pulse-config-test-"));
  process.env["PULSE_CONFIG_DIR"] = testDir;
  // Clear PULSE_PROFILE so no leftover env var leaks in
  delete process.env["PULSE_PROFILE"];
});

afterEach(async () => {
  delete process.env["PULSE_CONFIG_DIR"];
  delete process.env["PULSE_PROFILE"];
  await rm(testDir, { recursive: true, force: true });
});

// --- listProfiles ---

it("listProfiles: returns an empty array when the profiles directory does not exist", async () => {
  const { listProfiles } = await importConfig();
  const result = await listProfiles();
  expect(result).toEqual([]);
});

it("listProfiles: created profiles appear in the list", async () => {
  const { saveConfig, listProfiles } = await importConfig();
  await saveConfig("my-pulse", {
    worker_name: "my-pulse",
    endpoint: "https://my-pulse.example.workers.dev",
    credential: "cred-abc",
    inbox: "default",
  });
  await saveConfig("team-inbox", {
    worker_name: "team-inbox",
    endpoint: "https://team-inbox.example.workers.dev",
    credential: "cred-xyz",
    inbox: "default",
  });
  const result = await listProfiles();
  expect(result).toEqual(["my-pulse", "team-inbox"]);
});

// --- saveConfig / loadConfig ---

it("saveConfig → loadConfig: can read and write in the profile directory", async () => {
  const { saveConfig, loadConfig } = await importConfig();
  const config = {
    worker_name: "my-pulse",
    endpoint: "https://my-pulse.example.workers.dev",
    credential: "secret-credential",
    inbox: "default",
  };
  await saveConfig("my-pulse", config);
  const loaded = await loadConfig("my-pulse");
  expect(loaded).toEqual(config);
});

it("loadConfig: errors when the given profile does not exist", async () => {
  const { loadConfig } = await importConfig();
  await expect(loadConfig("nonexistent")).rejects.toThrow("nonexistent");
});

it("loadConfig: errors when required fields are missing", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const dir = join(testDir, "profiles", "broken");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ worker_name: "broken" }), // missing endpoint / credential
    "utf-8",
  );
  const { loadConfig } = await importConfig();
  await expect(loadConfig("broken")).rejects.toThrow("Invalid config file format");
});

// --- secrets fields and permissions (setup idempotency) ---

it("saveConfig → loadConfig: can read and write secrets fields (encryption_key etc.)", async () => {
  const { saveConfig, loadConfig } = await importConfig();
  const config = {
    worker_name: "my-pulse",
    endpoint: "https://my-pulse.example.workers.dev",
    credential: "secret-credential",
    inbox: "default",
    encryption_key: "enc-key-abc",
    admin_token: "admin-token-xyz",
    cloudflare_account_id: "account-123",
    cloudflare_auth: "wrangler" as const,
  };
  await saveConfig("my-pulse", config);
  const loaded = await loadConfig("my-pulse");
  expect(loaded).toEqual(config);
});

it("loadConfig: can load existing configs without secrets fields (backward compat)", async () => {
  const { saveConfig, loadConfig } = await importConfig();
  await saveConfig("legacy", {
    worker_name: "legacy",
    endpoint: "https://legacy.example.workers.dev",
    credential: "cred",
    inbox: "default",
  });
  const loaded = await loadConfig("legacy");
  expect(loaded.encryption_key).toBeUndefined();
  expect(loaded.admin_token).toBeUndefined();
});

it("saveConfig: writes config.json with permission 0600", async () => {
  const { stat } = await import("node:fs/promises");
  const { saveConfig } = await importConfig();
  await saveConfig("perm-check", {
    worker_name: "perm-check",
    endpoint: "https://perm.example.workers.dev",
    credential: "cred",
    inbox: "default",
  });
  const info = await stat(join(testDir, "profiles", "perm-check", "config.json"));
  expect(info.mode & 0o777).toBe(0o600);
});

it("loadConfigIfExists: returns null for a nonexistent profile", async () => {
  const { loadConfigIfExists } = await importConfig();
  const result = await loadConfigIfExists("nonexistent");
  expect(result).toBeNull();
});

it("loadConfigIfExists: returns the config for an existing profile", async () => {
  const { saveConfig, loadConfigIfExists } = await importConfig();
  await saveConfig("exists", {
    worker_name: "exists",
    endpoint: "https://exists.example.workers.dev",
    credential: "cred",
    inbox: "default",
  });
  const result = await loadConfigIfExists("exists");
  expect(result?.worker_name).toBe("exists");
});

// --- resolveProfile precedence ---

it("resolveProfile: gives the PULSE_PROFILE env var highest precedence", async () => {
  const { setCurrentProfile, resolveProfile } = await importConfig();
  // Set a different profile as current
  await setCurrentProfile("current-profile");
  // Override via the env var
  process.env["PULSE_PROFILE"] = "env-profile";
  const name = await resolveProfile();
  expect(name).toBe("env-profile");
});

it("resolveProfile: falls back to the current file without PULSE_PROFILE", async () => {
  const { setCurrentProfile, resolveProfile } = await importConfig();
  await setCurrentProfile("my-profile");
  const name = await resolveProfile();
  expect(name).toBe("my-profile");
});

it("resolveProfile: errors when neither is set", async () => {
  const { resolveProfile } = await importConfig();
  await expect(resolveProfile()).rejects.toThrow("No profile is configured");
});

// --- setCurrentProfile / getCurrentProfile ---

it("setCurrentProfile → getCurrentProfile: can read and write the current file", async () => {
  const { setCurrentProfile, getCurrentProfile } = await importConfig();
  await setCurrentProfile("my-pulse");
  const current = await getCurrentProfile();
  expect(current).toBe("my-pulse");
});

it("getCurrentProfile: returns null when the current file does not exist", async () => {
  const { getCurrentProfile } = await importConfig();
  const current = await getCurrentProfile();
  expect(current).toBeNull();
});

// --- Profile resolution in loadConfig ---

it("loadConfig: resolves via resolveProfile() when profileName is omitted", async () => {
  const { saveConfig, setCurrentProfile, loadConfig } = await importConfig();
  const config = {
    worker_name: "default-profile",
    endpoint: "https://default.example.workers.dev",
    credential: "cred-default",
    inbox: "default",
  };
  await saveConfig("default-profile", config);
  await setCurrentProfile("default-profile");
  const loaded = await loadConfig();
  expect(loaded).toEqual(config);
});

// --- Profile name validation (cli.md §1.1) ---

// A profile name is a path segment under profiles/, so a traversal used to read and
// write straight through the config directory.
const BAD_PROFILE_NAMES = [
  "../../evil",
  "..",
  ".",
  "a/b",
  "/etc/pulse",
  "-leading",
  ".hidden",
  "with space",
  "sub\\dir",
  "x".repeat(65),
  "",
];

it("saveConfig: refuses a profile name that escapes the profiles directory", async () => {
  const { readdir } = await import("node:fs/promises");
  const { saveConfig } = await importConfig();

  for (const name of BAD_PROFILE_NAMES) {
    await expect(
      saveConfig(name, {
        worker_name: "w",
        endpoint: "https://w.example.workers.dev",
        credential: "cred",
        inbox: "default",
      }),
      name,
    ).rejects.toThrow("Invalid profile name");
  }

  // Nothing was written anywhere under the config dir
  const entries = await readdir(testDir).catch(() => []);
  expect(entries).toEqual([]);
});

it("loadConfig / setCurrentProfile: refuse an invalid profile name", async () => {
  const { loadConfig, setCurrentProfile } = await importConfig();
  for (const name of BAD_PROFILE_NAMES) {
    await expect(loadConfig(name), name).rejects.toThrow("Invalid profile name");
    await expect(setCurrentProfile(name), name).rejects.toThrow("Invalid profile name");
  }
});

it("resolveProfile: refuses an invalid PULSE_PROFILE and an invalid current file", async () => {
  const { resolveProfile, setCurrentProfile } = await importConfig();

  process.env["PULSE_PROFILE"] = "../../evil";
  await expect(resolveProfile()).rejects.toThrow("PULSE_PROFILE");
  delete process.env["PULSE_PROFILE"];

  // A hand-edited current file must not bypass the check either
  await setCurrentProfile("ok-profile");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(testDir, "current"), "../../evil\n", "utf-8");
  await expect(resolveProfile()).rejects.toThrow("Invalid profile name");
});

// --- endpoint scheme (cli.md §1.1) ---

it("loadConfig: rejects a non-https endpoint but allows http on loopback", async () => {
  const { saveConfig, loadConfig } = await importConfig();
  const base = { worker_name: "w", credential: "cred", inbox: "default" };

  for (const endpoint of [
    "http://pulse.example.com",
    "ftp://pulse.example.com",
    "not-a-url",
    "http://127.0.0.1.evil.com",
  ]) {
    await saveConfig("scheme", { ...base, endpoint: "https://ok.example.workers.dev" });
    // Write the bad endpoint directly: saveConfig takes an already-typed Config
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(testDir, "profiles", "scheme", "config.json"),
      JSON.stringify({ ...base, endpoint }),
      "utf-8",
    );
    await expect(loadConfig("scheme"), endpoint).rejects.toThrow("Invalid config file format");
  }

  for (const endpoint of ["https://pulse.example.workers.dev", "http://127.0.0.1:8787"]) {
    await saveConfig("scheme-ok", { ...base, endpoint });
    expect((await loadConfig("scheme-ok")).endpoint, endpoint).toBe(endpoint);
  }
});

// --- directory permissions and atomic write (cli.md §1.1) ---

it("saveConfig: creates the config and profile directories with mode 0700", async () => {
  const { stat } = await import("node:fs/promises");
  const { saveConfig } = await importConfig();
  await saveConfig("perm-dirs", {
    worker_name: "perm-dirs",
    endpoint: "https://perm.example.workers.dev",
    credential: "cred",
    inbox: "default",
  });

  for (const dir of [join(testDir, "profiles"), join(testDir, "profiles", "perm-dirs")]) {
    expect((await stat(dir)).mode & 0o777, dir).toBe(0o700);
  }
});

it("saveConfig: tightens an existing directory that was created world-readable", async () => {
  const { mkdir, stat } = await import("node:fs/promises");
  await mkdir(join(testDir, "profiles", "loose"), { recursive: true, mode: 0o755 });

  const { saveConfig } = await importConfig();
  await saveConfig("loose", {
    worker_name: "loose",
    endpoint: "https://loose.example.workers.dev",
    credential: "cred",
    inbox: "default",
  });

  expect((await stat(join(testDir, "profiles", "loose"))).mode & 0o777).toBe(0o700);
});

it("saveConfig: leaves the previous config.json intact when the write fails", async () => {
  const { vi } = await import("vitest");
  const { readdir } = await import("node:fs/promises");
  const good = {
    worker_name: "atomic",
    endpoint: "https://atomic.example.workers.dev",
    credential: "original-credential",
    inbox: "default",
    encryption_key: "original-key",
  };

  const { saveConfig, loadConfig } = await importConfig();
  await saveConfig("atomic", good);

  // Fail the rename, i.e. after the replacement has been written to the temporary
  // file. An in-place rewrite would have truncated config.json by this point, and
  // losing encryption_key makes every stored webhook secret undecryptable.
  vi.resetModules();
  vi.doMock("node:fs/promises", async () => {
    const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
    return { ...actual, rename: () => Promise.reject(new Error("simulated rename failure")) };
  });
  const { saveConfig: failingSave } = await import("./config.js");
  await expect(failingSave("atomic", { ...good, credential: "replacement" })).rejects.toThrow(
    "simulated rename failure",
  );
  vi.doUnmock("node:fs/promises");

  expect(await loadConfig("atomic")).toEqual(good);
  // No temporary file left behind
  expect(await readdir(join(testDir, "profiles", "atomic"))).toEqual(["config.json"]);
});

it("loadConfig: --profile can override current (verified via PULSE_PROFILE)", async () => {
  const { saveConfig, setCurrentProfile, loadConfig } = await importConfig();
  await saveConfig("profile-a", {
    worker_name: "profile-a",
    endpoint: "https://a.example.workers.dev",
    credential: "cred-a",
    inbox: "default",
  });
  await saveConfig("profile-b", {
    worker_name: "profile-b",
    endpoint: "https://b.example.workers.dev",
    credential: "cred-b",
    inbox: "default",
  });
  await setCurrentProfile("profile-a");
  // Explicitly specify profile-b
  const loaded = await loadConfig("profile-b");
  expect(loaded.worker_name).toBe("profile-b");
});
