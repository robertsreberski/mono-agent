import { useEffect, useId, useState } from "react";

import { api } from "../../api";
import { useSharedChromeStatus } from "../../shared-chrome";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;

/** Download path of the unpacked build (a zip with one `mono-agent-for-chrome/` folder). */
export const CHROME_EXTENSION_DOWNLOAD = "/api/v1/browser/extension-package/download";

/**
 * Settings → Console → Chrome extension (D1): the unpacked "mono-agent for
 * Chrome" build this console serves, how to load it, and whether it is
 * connected right now.
 */
export function ChromeExtensionSection() {
  const id = useId();
  const { status } = useSharedChromeStatus();
  const [pkg, setPkg] = useState<ExtensionPackage | null | "failed">(null);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => api.browserExtensionPackage(controller.signal))
      .then(setPkg, () => { if (!controller.signal.aborted) setPkg("failed"); });
    return () => controller.abort();
  }, []);
  const connection = status === null ? "Checking…"
    : status.connected && status.extension !== null ? `Connected · version ${status.extension.version}` : "Not connected";
  const copyFolder = async (directory: string) => {
    try {
      await navigator.clipboard.writeText(directory);
      setCopied("Folder path copied.");
    } catch {
      setCopied("Copy the folder path by hand.");
    }
  };
  return <>
    <div className="settings-group chrome-extension-group">
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">mono-agent for Chrome</span>
          <span className="settings-row-note">Opens this console in Chrome’s side panel and gives each conversation a tab group its agent can use.</span></span>
        <span className={`settings-fact-value chrome-extension-connection${status?.connected === true ? " is-connected" : ""}`} role="status">{connection}</span>
      </div>
      {pkg === "failed" && <div className="settings-row"><span className="settings-row-note">Could not read this console’s extension build.</span></div>}
      {pkg !== null && pkg !== "failed" && !pkg.available && <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">No build in this console</span>
          <span className="settings-row-note">Build the web package (<code>pnpm run build</code>) to include the extension.</span></span>
      </div>}
      {pkg !== null && pkg !== "failed" && pkg.available && <>
        <div className="settings-row">
          <span className="settings-row-copy"><span className="settings-row-title">Download</span>
            <span className="settings-row-note">Version {pkg.version} · extension id <code className="chrome-extension-id">{pkg.id}</code></span></span>
          <a className="settings-button" href={CHROME_EXTENSION_DOWNLOAD} download>Download .zip</a>
        </div>
        {pkg.directory !== null && <div className="settings-row chrome-extension-folder-row">
          <span className="settings-row-copy"><span className="settings-row-title">Folder on this computer</span>
            <span className="settings-row-note chrome-extension-folder" id={`${id}-folder`}>{pkg.directory}</span></span>
          <button type="button" className="settings-button" aria-describedby={`${id}-folder`} onClick={() => void copyFolder(pkg.directory!)}>Copy path</button>
        </div>}
      </>}
    </div>
    <section className="settings-field chrome-extension-install" aria-labelledby={`${id}-steps`}>
      <h3 className="dashboard-section-label" id={`${id}-steps`}>Install</h3>
      <ol className="chrome-extension-steps">
        <li>Download the .zip and unzip it, or use the folder above when Chrome runs on this computer.</li>
        <li>In Chrome, open <code>chrome://extensions</code> and turn on <b>Developer mode</b>.</li>
        <li>Choose <b>Load unpacked</b> and select the <code>mono-agent-for-chrome</code> folder.</li>
        <li>Click the mono-agent icon in the toolbar to open the side panel. Its settings default to <code>http://localhost:5050</code>.</li>
      </ol>
      <p className="settings-field-note">To update, replace the folder with a newer download and press the reload button on the extension’s card. Alt/Option-click in a page (or the panel’s Pick element button, then a click) adds that element to your message.</p>
    </section>
    <p className="settings-field-note" role="status">{copied}</p>
  </>;
}
