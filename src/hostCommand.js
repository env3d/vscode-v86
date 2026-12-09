const vscode = require("vscode");
const { bridge } = require("./bridgeClient");

const OSC_START = "\x1b]777;";
const OSC_END = "\x07";
const MAX_BUFFER_LEN = 65536;

let activeBus = null;
let oscBuffer = "";

// Utility functions

function setHostCommandBus(bus) {
  activeBus = bus;
}

function partialPrefixLength(str, prefix) {
  const maxCheck = Math.min(str.length, prefix.length - 1);
  for (let len = maxCheck; len > 0; len--) {
    if (str.endsWith(prefix.slice(0, len))) return len;
  }
  return 0;
}

function processChunk(chunk, onCleanText, bus = activeBus) {
  oscBuffer += chunk;

  while (true) {
    const start = oscBuffer.indexOf(OSC_START);

    if (start === -1) {
      const keep = partialPrefixLength(oscBuffer, OSC_START);
      const flushLen = oscBuffer.length - keep;
      if (flushLen > 0) {
        onCleanText(oscBuffer.slice(0, flushLen));
        oscBuffer = oscBuffer.slice(flushLen);
      }
      return;
    }

    if (start > 0) {
      onCleanText(oscBuffer.slice(0, start));
      oscBuffer = oscBuffer.slice(start);
    }

    const end = oscBuffer.indexOf(OSC_END, OSC_START.length);
    if (end === -1) {
      if (oscBuffer.length > MAX_BUFFER_LEN) {
        onCleanText(oscBuffer);
        oscBuffer = "";
      }
      return;
    }

    const rawBody = oscBuffer.slice(OSC_START.length, end);
    oscBuffer = oscBuffer.slice(end + 1);
    bus?.dispatchRaw(rawBody);
  }
}

function waitForInitDone(fallbackPath = "/root", timeoutMs = 30000) {
  if (!activeBus) return Promise.resolve(fallbackPath);

  return new Promise((resolve) => {
    let settled = false;
    let disposable = null;

    const finish = (path) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      disposable?.dispose();
      resolve((path || "").trim() || fallbackPath);
    };

    const timer = setTimeout(() => finish(fallbackPath), timeoutMs);

    disposable = activeBus.register("INIT_DONE", (_payload, rawPayload) => {
      finish(rawPayload);
    });
  });
}

// Key class for managing host command handlers and dispatching commands

class HostCommandBus {
  constructor() {
    this._handlers = new Map();
  }

  register(command, handler) {
    if (!this._handlers.has(command)) {
      this._handlers.set(command, new Set());
    }
    this._handlers.get(command).add(handler);

    return new vscode.Disposable(() => {
      const set = this._handlers.get(command);
      if (set) {
        set.delete(handler);
        if (set.size === 0) this._handlers.delete(command);
      }
    });
  }

  dispatchRaw(rawBody) {
    this._dispatch(rawBody);
  }

  _dispatch(rawBody) {
    const sepIdx = rawBody.indexOf(":");
    const command = (sepIdx === -1 ? rawBody : rawBody.slice(0, sepIdx)).trim();
    const rawPayload = sepIdx === -1 ? "" : rawBody.slice(sepIdx + 1);

    let payload = rawPayload;
    if (rawPayload) {
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        // Keep raw string when payload is not JSON
      }
    }

    const handlers = this._handlers.get(command);
    if (!handlers || handlers.size === 0) {
      console.warn(`[hostCommand] Unhandled OSC 777 command: ${command}`, payload);
      return;
    }

    for (const handler of handlers) {
      Promise.resolve(handler(payload, rawPayload)).catch((err) => {
        console.error(`[hostCommand] Error in handler for ${command}:`, err);
      });
    }
  }
}

// Utility function to register default host commands for common actions
// Because bus is used in multiple places, this function is provided to register default commands 
// when bus is passed in.  Alternative is to create a singleton bus instance.

function registerDefaultHostCommands(bus) {
  return [
    bus.register("INIT_DONE", (_payload, rawPayload) => {
      const mountPath = (rawPayload || "").trim();
      if (mountPath) {
        console.log(`[v86] INIT_DONE received for ${mountPath}`);
      }
    }),
    bus.register("SHOW_DISPLAY", () => {
      bridge.postMessage({ target: "v86-host", action: "toggleDisplay" });
    }),
    bus.register("SAVE_SNAPSHOT", () => {
      vscode.commands.executeCommand("v86.saveSnapshot");
    }),
    bus.register("NOTIFY", (payload) => {
      const text = typeof payload === "object" ? payload.message : String(payload);
      if (text) vscode.window.showInformationMessage(text);
    }),
    bus.register("SAVE_GIT_CREDS", (payload) => {
      if (payload && typeof payload === "object" && payload.token) {
        bridge.postMessage({
          target: "v86-host",
          action: "saveGitCreds",
          creds: payload,
        });
      }
      vscode.window.showInformationMessage("GitHub credentials saved");
    }),
    bus.register("CLEAR_GIT_CREDS", () => {
      bridge.postMessage({ target: "v86-host", action: "clearGitCreds" });
      vscode.window.showInformationMessage("GitHub credentials cleared");
    }),
    bus.register("COPY_CLIPBOARD", async (payload, rawPayload) => {
      const code =
        typeof payload === "object" && payload !== null
          ? (payload.code || "").trim()
          : String(payload ?? rawPayload ?? "").trim();

      if (!code) return;

      const message =
        typeof payload === "object" && payload !== null && payload.message
          ? payload.message
          : `Code copied to clipboard: ${code}`;

      await vscode.env.clipboard.writeText(code);
      console.log(`[v86] ${message} (${code})`);
      vscode.window.showInformationMessage(message);
    }),
    bus.register("REPORT_GRADE", async (payload, rawPayload) => {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload ?? rawPayload);
      try {
        const res = await fetch("https://test.jmadar.workers.dev/update-grade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        const text = await res.text();
        if (res.ok) {
          vscode.window.showInformationMessage("Grade submitted to LMS.");
        } else {
          vscode.window.showWarningMessage(`Grade submission failed (${res.status}): ${text}`);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`Grade submission error: ${err.message}`);
      }
    }),
  ];
}

module.exports = {
  HostCommandBus,
  registerDefaultHostCommands,
  setHostCommandBus,
  processChunk,
  waitForInitDone,
};