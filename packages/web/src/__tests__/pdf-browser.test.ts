import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findPdfBrowser, launchPdfBrowser, pdfBrowserArguments, pdfBrowserCandidates, pdfBrowserEnvironment, PDF_BROWSER_PROFILE_PREFIX, usablePdfBrowser } from "../pdf-browser.js";

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });
const folder = async (): Promise<string> => { const path = await mkdtemp(join(tmpdir(), "pdf-browser-test-")); folders.push(path); return path; };

/** Processes whose command line names `marker`, other than the `ps` looking for them. */
const running = (marker: string): string[] => execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" })
  .split("\n").filter((line) => line.includes(marker) && !line.includes("ps -ax"));
const profiles = async (): Promise<string[]> => (await readdir(tmpdir())).filter((name) => name.startsWith(PDF_BROWSER_PROFILE_PREFIX));

describe("the PDF export's browser", () => {
  it("prefers Chrome, then Chromium, then Edge, and only browsers already installed", () => {
    const mac = pdfBrowserCandidates("darwin", "/Users/example");
    expect(mac[0]).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(mac[1]).toBe("/Users/example/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(mac.findIndex((path) => path.includes("Chromium"))).toBeLessThan(mac.findIndex((path) => path.includes("Edge")));
    const linux = pdfBrowserCandidates("linux", "/home/example");
    expect(linux[0]).toBe("/usr/bin/google-chrome-stable");
    expect(linux).toContain("/usr/bin/chromium");
    expect(linux).toContain("/opt/microsoft/msedge/msedge");
    expect(linux.some((path) => path.startsWith("/snap/"))).toBe(false);
    expect(pdfBrowserCandidates("win32")).toEqual([]);
    expect(findPdfBrowser({ platform: "linux", home: "/home/example", usable: (path) => path.includes("chromium") })).toBe("/usr/bin/chromium");
    expect(findPdfBrowser({ platform: "darwin", home: "/Users/example", usable: (path) => path.startsWith("/Users/example/Applications/Microsoft Edge") }))
      .toBe("/Users/example/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    expect(findPdfBrowser({ platform: "linux", usable: () => false })).toBeUndefined();
  });

  it("skips files that cannot run and wrappers that hand over to a Snap package", async () => {
    const dir = await folder();
    const plain = join(dir, "chrome"); const snap = join(dir, "chromium-browser"); const text = join(dir, "notes");
    await writeFile(plain, "#!/bin/sh\nexec true\n"); await chmod(plain, 0o755);
    await writeFile(snap, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n# snap\n"); await chmod(snap, 0o755);
    await writeFile(text, "not a program");
    expect(usablePdfBrowser(plain)).toBe(true);
    expect(usablePdfBrowser(snap)).toBe(false);
    expect(usablePdfBrowser(text)).toBe(false);
    expect(usablePdfBrowser(join(dir, "missing"))).toBe(false);
  });

  it("starts headless with its own profile, its sandbox on and no way to the network", () => {
    const args = pdfBrowserArguments("/tmp/profile-fixture");
    expect(args).toEqual(expect.arrayContaining(["--headless", "--remote-debugging-pipe", "--user-data-dir=/tmp/profile-fixture",
      "--host-resolver-rules=MAP * ~NOTFOUND", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--use-mock-keychain"]));
    expect(args.some((arg) => /no-sandbox|remote-debugging-port|disable-web-security/u.test(arg))).toBe(false);
    // The service's secrets stay with the service; the browser's home is its profile.
    expect(pdfBrowserEnvironment("/tmp/profile-fixture", { PATH: "/usr/bin", HOME: "/home/example", EXAMPLE_API_KEY: "fixture-secret", TZ: "UTC" }))
      .toEqual({ PATH: "/usr/bin", TZ: "UTC", HOME: "/tmp/profile-fixture", XDG_CONFIG_HOME: "/tmp/profile-fixture", XDG_CACHE_HOME: "/tmp/profile-fixture" });
  });

  it("kills a browser that never answers, with every process it started, and removes its profile", async () => {
    const dir = await folder();
    // A "browser" that starts a helper and then ignores its pipe forever. The
    // odd durations name its processes.
    const seconds = 4000 + Math.floor(Math.random() * 50_000);
    const fake = join(dir, "browser.sh");
    await writeFile(fake, `#!/bin/sh\nsleep ${seconds} &\nsleep ${seconds + 1}\n`);
    await chmod(fake, 0o755);
    const before = await profiles();
    const started = Date.now();
    const launching = launchPdfBrowser(fake, { signal: new AbortController().signal, timeoutMs: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Positive control: both processes were found while they ran.
    expect([...running(`sleep ${seconds}`), ...running(`sleep ${seconds + 1}`)]).toHaveLength(2);
    await expect(launching).rejects.toThrow("did not start in time");
    expect(Date.now() - started).toBeLessThan(6_000);
    expect([...running(`sleep ${seconds}`), ...running(`sleep ${seconds + 1}`), ...running(dir)]).toEqual([]);
    expect((await profiles()).filter((name) => !before.includes(name))).toEqual([]);
  });

  it("kills it at once when the export is cancelled while it starts", async () => {
    const dir = await folder();
    const seconds = 4000 + Math.floor(Math.random() * 50_000);
    const fake = join(dir, "browser.sh");
    await writeFile(fake, `#!/bin/sh\nsleep ${seconds} &\nsleep ${seconds + 1}\n`);
    await chmod(fake, 0o755);
    const before = await profiles();
    const controller = new AbortController();
    const launching = launchPdfBrowser(fake, { signal: controller.signal, timeoutMs: 30_000 });
    setTimeout(() => controller.abort(new Error("export cancelled")), 300);
    await expect(launching).rejects.toThrow("export cancelled");
    expect([...running(`sleep ${seconds}`), ...running(`sleep ${seconds + 1}`), ...running(dir)]).toEqual([]);
    expect((await profiles()).filter((name) => !before.includes(name))).toEqual([]);
  });

  it("starts nothing when cancelled while its profile is being made", async () => {
    const dir = await folder();
    const ran = join(dir, "ran");
    const fake = join(dir, "browser.sh");
    await writeFile(fake, `#!/bin/sh\ntouch "${ran}"\nsleep 30\n`);
    await chmod(fake, 0o755);
    const before = await profiles();
    const controller = new AbortController();
    const launching = launchPdfBrowser(fake, { signal: controller.signal, timeoutMs: 1_000 });
    controller.abort(new Error("export cancelled"));
    await expect(launching).rejects.toThrow("export cancelled");
    expect(await readdir(dir)).toEqual(["browser.sh"]);
    expect((await profiles()).filter((name) => !before.includes(name))).toEqual([]);
  });

  it("kills the helpers of a launcher that exits without answering", async () => {
    const dir = await folder();
    const seconds = 4000 + Math.floor(Math.random() * 50_000);
    const go = join(dir, "go");
    const fake = join(dir, "browser.sh");
    await writeFile(fake, `#!/bin/sh\nsleep ${seconds} &\nwhile [ ! -e "${go}" ]; do sleep 0.05; done\n`);
    await chmod(fake, 0o755);
    const launching = launchPdfBrowser(fake, { signal: new AbortController().signal, timeoutMs: 20_000 });
    launching.catch(() => undefined);
    // Positive control: the helper ran; only then does the launcher leave.
    await vi.waitFor(() => expect(running(`sleep ${seconds}`)).toHaveLength(1), { timeout: 10_000, interval: 50 });
    await writeFile(go, "");
    await expect(launching).rejects.toThrow();
    await vi.waitFor(() => expect(running(`sleep ${seconds}`)).toEqual([]));
  });

  it("rejects, without leaving a profile, when the program cannot start", async () => {
    const before = await profiles();
    await expect(launchPdfBrowser(join(await folder(), "missing-browser"), { signal: new AbortController().signal, timeoutMs: 2_000 })).rejects.toThrow();
    expect((await profiles()).filter((name) => !before.includes(name))).toEqual([]);
  });
});
