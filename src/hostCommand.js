const vscode = require("vscode");
const { bridge } = require("./bridgeClient");

const OSC_START = "\x1b]777;";
const OSC_END = "\x07";
const MAX_BUFFER_LEN = 65536;

class HostCommandBus {
  constructor() {
    this._handlers = new Map();
    this._buffer = "";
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

  processChunk(chunk, onCleanText) {
    this._buffer += chunk;

    while (true) {
      const start = this._buffer.indexOf(OSC_START);

      if (start === -1) {
        const keep = this._partialPrefixLength(this._buffer, OSC_START);
        const flushLen = this._buffer.length - keep;
        if (flushLen > 0) {
          onCleanText(this._buffer.slice(0, flushLen));
          this._buffer = this._buffer.slice(flushLen);
        }
        return;
      }

      if (start > 0) {
        onCleanText(this._buffer.slice(0, start));
        this._buffer = this._buffer.slice(start);
      }

      const end = this._buffer.indexOf(OSC_END, OSC_START.length);
      if (end === -1) {
        if (this._buffer.length > MAX_BUFFER_LEN) {
          onCleanText(this._buffer);
          this._buffer = "";
        }
        return;
      }

      const rawBody = this._buffer.slice(OSC_START.length, end);
      this._buffer = this._buffer.slice(end + 1);
      this._dispatch(rawBody);
    }
  }

  _partialPrefixLength(str, prefix) {
    const maxCheck = Math.min(str.length, prefix.length - 1);
    for (let len = maxCheck; len > 0; len--) {
      if (str.endsWith(prefix.slice(0, len))) return len;
    }
    return 0;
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

function registerDefaultHostCommands(bus) {
  return [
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
    }),
    bus.register("GITHUB_CODE", async (payload, rawPayload) => {
      const code = (typeof payload === "string" ? payload : rawPayload || "").trim();
      if (!code) return;

      const picked = await vscode.window.showInformationMessage(
        `GitHub Device Code: ${code}`,
        "Copy Code"
      );
      if (picked === "Copy Code") {
        await vscode.env.clipboard.writeText(code);
        vscode.window.showInformationMessage(`Copied ${code} to clipboard.`);
      }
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
};