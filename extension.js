const vscode = require("vscode");


// ==== host commands ====
// Extension can process terminal output from the v86 Alpine VM via OSC 777 escape sequences, e.g.:
// Test this by issuing the following command in the Alpine VM terminal:
// printf '\033]777;NOTIFY:Hello from Alpine!\007'

const OSC_START = "\x1b]777;";
const OSC_END = "\x07";
const MAX_BUFFER_LEN = 65536; // safety cap against unterminated sequences

class HostCommandBus {
  constructor() {
    this._handlers = new Map();
    this._buffer = "";
  }

  /**
   * Register a handler for a specific OSC 777 command name.
   * Returns a vscode.Disposable so it can be pushed to context.subscriptions.
   */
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

  /**
   * Consumes a raw serial0 chunk, strips any complete \x1b]777;...\x07 frames,
   * dispatches their commands, and forwards clean terminal text to onCleanText.
   */
  processChunk(chunk, onCleanText) {
    this._buffer += chunk;

    while (true) {
      const start = this._buffer.indexOf(OSC_START);

      if (start === -1) {
        // Retain only the tail that could be a partial prefix of "\x1b]777;"
        const keep = this._partialPrefixLength(this._buffer, OSC_START);
        const flushLen = this._buffer.length - keep;
        if (flushLen > 0) {
          onCleanText(this._buffer.slice(0, flushLen));
          this._buffer = this._buffer.slice(flushLen);
        }
        return;
      }

      // Forward any normal terminal output appearing before the OSC frame
      if (start > 0) {
        onCleanText(this._buffer.slice(0, start));
        this._buffer = this._buffer.slice(start);
      }

      const end = this._buffer.indexOf(OSC_END, OSC_START.length);
      if (end === -1) {
        // Guard against an unterminated escape sequence stalling output forever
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
      if (str.endsWith(prefix.slice(0, len))) {
        return len;
      }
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
        // Leave as plain string if not JSON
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

/**
 * Registers built-in v86 host commands on the bus.
 */
function registerDefaultHostCommands(bus, { bridge }) {
  return [
    // 1. Submit LTI grade from pytest
    bus.register("REPORT_GRADE", async (payload, rawPayload) => {
      const body = typeof payload === "string" ? payload : rawPayload;
      try {
        const res = await fetch("https://test.jmadar.workers.dev/update-grade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        const text = await res.text();
        console.log(`[LTI Bridge] ${res.status}:`, text);
        if (res.ok) {
          vscode.window.showInformationMessage("Grade submitted to LMS.");
        } else {
          vscode.window.showWarningMessage(`Grade submission failed (${res.status}): ${text}`);
        }
      } catch (err) {
        console.error("[LTI Bridge] POST failed:", err);
        vscode.window.showErrorMessage(`Grade submission error: ${err.message}`);
      }
    }),

    // 2. Toggle/open the v86 VGA display drawer
    bus.register("SHOW_DISPLAY", () => {
      bridge.postMessage({ target: "v86-host", action: "toggleDisplay" });
    }),

    // 3. Trigger an OPFS snapshot save from inside the VM
    bus.register("SAVE_SNAPSHOT", () => {
      vscode.commands.executeCommand("v86.saveSnapshot");
    }),

    // 4. Display a native VS Code notification toast from a guest script
    bus.register("NOTIFY", (payload) => {
      const text = typeof payload === "object" ? payload.message : String(payload);
      if (text) vscode.window.showInformationMessage(text);
    }),

    // 5. Bubble GitHub credentials emitted from the VM up to host localStorage
    bus.register("SAVE_GIT_CREDS", (payload) => {
      if (payload && typeof payload === "object" && payload.token) {
        bridge.postMessage({ target: "v86-host", action: "saveGitCreds", creds: payload });
      }
    }),

    // 6. Clear invalid/revoked cached GitHub credentials from host localStorage
    bus.register("CLEAR_GIT_CREDS", () => {
      bridge.postMessage({ target: "v86-host", action: "clearGitCreds" });
    }),

    // 7. Copy text to clipboard and optionally notify in VS Code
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

  ];
}
// ====== End of host commands ======

// --- 1. BroadcastChannel RPC & Stream Client ---
const bridge = new BroadcastChannel("v86-bridge");
const pendingRpc = new Map();
const serial0Listeners = new Set();
const hostCommands = new HostCommandBus();

bridge.onmessage = (event) => {
  const msg = event.data;
  if (msg?.source !== "v86-vm") return;

  // Filter OSC 777 host commands out of ttyS0 before forwarding to VS Code terminals
  if (msg.type === "serial0-output") {
    hostCommands.processChunk(msg.data, (cleanText) => {
      for (const listener of serial0Listeners) {
        listener(cleanText);
      }
    });
    return;
  }

  // Handle RPC responses from ttyS1
  if (msg.id) {
    const entry = pendingRpc.get(msg.id);
    if (entry) {
      pendingRpc.delete(msg.id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error || "VM RPC error"));
    }
  }
};

function vmRpc(action, payload = {}, timeoutMs = 15000) {
  const id = Math.random().toString(36).slice(2, 10);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`VM RPC timeout: ${action}`));
    }, timeoutMs);

    pendingRpc.set(id, {
      resolve: (res) => { clearTimeout(timer); resolve(res); },
      reject: (err) => { clearTimeout(timer); reject(err); }
    });

    bridge.postMessage({ target: "v86-vm", id, action, ...payload });
  });
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

// --- 2. Alpine Linux Pseudoterminal (ttyS0) ---
function createAlpinePty() {
  const writeEmitter = new vscode.EventEmitter();
  const closeEmitter = new vscode.EventEmitter();

  const onSerial0 = (data) => writeEmitter.fire(data);

  return {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open(initialDimensions) {
      serial0Listeners.add(onSerial0);
      if (initialDimensions) {
        vmRpc("resize", {
          cols: initialDimensions.columns,
          rows: initialDimensions.rows
        }).catch(() => {});
      }
      // Send a carriage return so the shell prompt renders immediately
      vmRpc("sendSerial0", { data: "\r" }).catch(() => {});
    },
    close() {
      serial0Listeners.delete(onSerial0);
    },
    handleInput(data) {
      vmRpc("sendSerial0", { data }).catch(() => {});
    },
    setDimensions(dimensions) {
      vmRpc("resize", {
        cols: dimensions.columns,
        rows: dimensions.rows
      }).catch(() => {});
    }
  };
}

// --- 3. Alpine Linux FileSystemProvider (ttyS1) ---
class AlpineFileSystemProvider {
  constructor() {
    console.log("[v86-fs] AlpineFileSystemProvider initialized");
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
  }

  watch() {
    return new vscode.Disposable(() => {});
  }

  async stat(uri) {
    console.log("[v86-fs] stat called for:", uri.toString());
    const p = uri.path || "/";
    const cmd = `if [ -d ${shQuote(p)} ]; then printf 'DIR 0 0\\n'; elif [ -f ${shQuote(p)} ]; then printf 'FILE %s %s\\n' "$(wc -c < ${shQuote(p)})" "$(date -r ${shQuote(p)} +%s 2>/dev/null || echo 0)"; else printf 'MISSING\\n'; fi`;
    const { output } = await vmRpc("exec", { cmd });
    const line = (output || "").trim();

    if (line === "MISSING" || !line) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const [kind, sizeStr, mtimeStr] = line.split(/\s+/);
    const mtime = (Number(mtimeStr) || 0) * 1000;

    return {
      type: kind === "DIR" ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: mtime,
      mtime,
      size: Number(sizeStr) || 0
    };
  }

  async readDirectory(uri) {
    const p = uri.path || "/";
    const cmd = `if [ ! -d ${shQuote(p)} ]; then printf '__NOTDIR__\\n'; else for f in ${shQuote(p)}/* ${shQuote(p)}/.*; do name=$(basename "$f"); [ "$name" = "." ] || [ "$name" = ".." ] || [ ! -e "$f" ] && continue; [ -d "$f" ] && printf 'D\\t%s\\n' "$name" || printf 'F\\t%s\\n' "$name"; done; fi`;
    const { output } = await vmRpc("exec", { cmd });

    if ((output || "").includes("__NOTDIR__")) {
      throw vscode.FileSystemError.FileNotADirectory(uri);
    }

    const entries = [];
    for (const line of (output || "").split("\n")) {
      if (!line.trim()) continue;
      const [tag, ...rest] = line.split("\t");
      const name = rest.join("\t");
      if (!name) continue;
      entries.push([
        name,
        tag === "D" ? vscode.FileType.Directory : vscode.FileType.File
      ]);
    }
    return entries;
  }

  async createDirectory(uri) {
    await vmRpc("exec", { cmd: `mkdir -p ${shQuote(uri.path)}` });
    this._fireSoon({ type: vscode.FileChangeType.Created, uri });
  }

  async readFile(uri) {
    const cmd = `[ -f ${shQuote(uri.path)} ] && base64 ${shQuote(uri.path)} || printf '__MISSING__'`;
    const { output } = await vmRpc("exec", { cmd });
    const trimmed = (output || "").trim();

    if (trimmed === "__MISSING__") {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const bin = atob(trimmed.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async writeFile(uri, content, options) {
    const p = uri.path;
    const { output } = await vmRpc("exec", {
      cmd: `[ -e ${shQuote(p)} ] && printf 'EXISTS' || printf 'NEW'`
    });
    const exists = (output || "").trim() === "EXISTS";

    if (!exists && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (exists && options.create && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }

    let bin = "";
    for (let i = 0; i < content.length; i++) bin += String.fromCharCode(content[i]);
    const b64 = btoa(bin);

    await vmRpc("exec", {
      cmd: `mkdir -p "$(dirname ${shQuote(p)})" && printf '%s' '${b64}' | base64 -d > ${shQuote(p)}`
    });

    this._fireSoon({
      type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created,
      uri
    });
  }

  async delete(uri, options) {
    const flag = options.recursive ? "-rf" : "-f";
    await vmRpc("exec", { cmd: `rm ${flag} ${shQuote(uri.path)}` });
    this._fireSoon({ type: vscode.FileChangeType.Deleted, uri });
  }

  async rename(oldUri, newUri, options) {
    if (!options.overwrite) {
      const { output } = await vmRpc("exec", {
        cmd: `[ -e ${shQuote(newUri.path)} ] && printf 'EXISTS' || printf 'OK'`
      });
      if ((output || "").trim() === "EXISTS") {
        throw vscode.FileSystemError.FileExists(newUri);
      }
    }
    await vmRpc("exec", {
      cmd: `mkdir -p "$(dirname ${shQuote(newUri.path)})" && mv -f ${shQuote(oldUri.path)} ${shQuote(newUri.path)}`
    });
    this._fireSoon(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri }
    );
  }

  _fireSoon(...events) {
    this._emitter.fire(events);
  }
}

// --- 4. Extension Activation ---
function activate(context) {
  context.subscriptions.push(
    ...registerDefaultHostCommands(hostCommands, { bridge })
  );

  // Extension loading progress notification
  let bootProgress = null;
  let resolveBoot = null;
  let bootFinished = false;

  function startBootNotification() {
    if (bootProgress || bootFinished) return;
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Alpine Linux VM",
        cancellable: false,
      },
      (progress) => {
        bootProgress = progress;
        progress.report({ message: "Starting..." });
        return new Promise((resolve) => {
          resolveBoot = resolve;
        });
      }
    );
  }

  // Start immediately on extension activation
  startBootNotification();

  // Track the active LLM progress notification so "llm initializing" / "generating..."
  // can update a single toast instead of popping up a new one on every chunk/status update.
  let llmProgress = null;
  let resolveLlmProgress = null;

  function setLlmNotification(message, { done = false } = {}) {
    if (done) {
      resolveLlmProgress?.();
      llmProgress = null;
      resolveLlmProgress = null;
      return;
    }

    if (!llmProgress) {
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Alpine LLM",
          cancellable: false,
        },
        (progress) => {
          llmProgress = progress;
          progress.report({ message });
          return new Promise((resolve) => {
            resolveLlmProgress = resolve;
          });
        }
      );
    } else {
      llmProgress.report({ message });
    }
  }  

  bridge.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.source !== "v86-vm") return;

    if (msg.type === "status" && msg.message) {
      if (!bootProgress && !bootFinished) startBootNotification();
      bootProgress?.report({ message: msg.message });
    } else if (msg.type === "ready") {
      bootFinished = true;
      bootProgress?.report({ message: "Ready" });
      resolveBoot?.();
      bootProgress = null;
    } else if (msg.type === "error") {
      bootFinished = true;
      resolveBoot?.();
      bootProgress = null;
      vscode.window
        .showErrorMessage(`Alpine VM Error: ${msg.error || "Unknown boot error"}`, "Reload")
        .then((choice) => {
          if (choice === "Reload") {
            vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    }
    
    // LLM related notifications
    else if (msg.type === "llm-initializing") {
      setLlmNotification(msg.message || "llm initializing");
    } else if (msg.type === "llm-generating") {
      setLlmNotification(msg.message || "generating...");
    } else if (msg.type === "llm-ready" || msg.type === "llm-done") {
      setLlmNotification("", { done: true });
    } else if (msg.type === "llm-error") {
      setLlmNotification("", { done: true });
      vscode.window.showErrorMessage(msg.message || "llm error");
    }

  });

  const fsProvider = new AlpineFileSystemProvider();

  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider("alpine", fsProvider, {
      isCaseSensitive: true
    })
  );

  context.subscriptions.push(
    vscode.window.registerTerminalProfileProvider("v86.alpineProfile", {
      provideTerminalProfile() {
        return new vscode.TerminalProfile({
          name: "Alpine Linux",
          pty: createAlpinePty()
        });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.openTerminal", () => {
      const term = vscode.window.createTerminal({
        name: "Alpine Linux",
        pty: createAlpinePty()
      });
      term.show();
      return term;
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.mountWorkspace", async () => {
      let rawRepo = "";
      let repoOwner = "";
      let repoName = "";
      let template = "";
      let contextCode = "";
      let subDir = "";
      let mountPath = "/root";
      let ghToken = "";
      let ghName = "";
      let ghEmail = "";

      try {
        const res = await vmRpc("getLaunchContext");
        rawRepo = res.rawRepo || "";
        repoOwner = res.repoOwner || "";
        repoName = res.repoName || "";
        template = res.template || "";
        contextCode = res.contextCode ?? res.context_code ?? "";
        subDir = res.subDir || "";
        mountPath = res.mountPath || "/root";
        ghToken = res.ghToken || "";
        ghName = res.ghName || "";
        ghEmail = res.ghEmail || "";
      } catch (error) {
        console.log("[v86] Error occurred while fetching launch context:", error);
      }

      const repoSlug = repoOwner && repoName ? `${repoOwner}/${repoName}` : rawRepo;
      const displayName = repoName
        ? (subDir ? `${repoName}/${subDir}` : repoName)
        : "Alpine (/root)";

      const buildInitCmd = () => {
        const args = [];
        if (repoSlug) args.push(`--repo ${shQuote(repoSlug)}`);
        if (template) args.push(`--template ${shQuote(template)}`);
        if (contextCode) args.push(`--context ${shQuote(contextCode)}`);
        if (subDir) args.push(`--subdir ${shQuote(subDir)}`);
        if (ghToken) args.push(`--token ${shQuote(ghToken)}`);
        if (ghName) args.push(`--git-name ${shQuote(ghName)}`);
        if (ghEmail) args.push(`--git-email ${shQuote(ghEmail)}`);
        // Need to set HOME=/root so that v86-init can write to 
        // /root/.gitconfig and /root/.git-credentials even without a shell login
        return `HOME=/root /usr/local/bin/v86-init ${args.join(" ")}`;
      };

      if (repoSlug) {
        const initCmd = buildInitCmd();

        // Check whether ttyS0 is waiting at getty login: (fresh boot) or already logged in (snapshot)
        const { output: ttyState } = await vmRpc("exec", {
          cmd: "ps | grep -q '[t]tyS0' && printf LOGIN || printf READY"
        }).catch(() => ({ output: "" }));

        if ((ttyState || "").trim() === "LOGIN") {
          // Fresh boot: open terminal first so gh-login Device Flow prompt is visible on ttyS0
          await vscode.commands.executeCommand("v86.openTerminal");
          await new Promise((r) => setTimeout(r, 200));

          await vmRpc("sendSerial0", { data: "root\r" }).catch(() => {});
          await new Promise((r) => setTimeout(r, 400));

          const initDonePromise = new Promise((resolve) => {
            const disposable = hostCommands.register("INIT_DONE", (_payload, rawPayload) => {
              disposable.dispose();
              resolve((rawPayload || "").trim() || mountPath);
            });
          });

          // Leading space keeps the command (and --token) out of ~/.ash_history
          await vmRpc("sendSerial0", { data: ` ${initCmd} && cd ${shQuote(mountPath)}\r` }).catch(() => {});
          const resolvedPath = await initDonePromise;
          if (resolvedPath) mountPath = resolvedPath;
        } else {
          // Resumed snapshot (or already logged in): run v86-init silently over ttyS1
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Initializing snapshot ${displayName}...`,
              cancellable: false,
            },
            async () => {
              try {
                const { output } = await vmRpc("exec", { cmd: initCmd }, 30000);
                const match = (output || "").match(/\x1b\]777;INIT_DONE:([^\x07]+)\x07/);
                if (match?.[1]) {
                  mountPath = match[1].trim();
                  vscode.window.showInformationMessage(`Workspace ${displayName} initialized.`);
                } else {
                  const errDetail = (output || "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
                  vscode.window.showErrorMessage(
                    `Workspace initialization failed${errDetail ? `: ${errDetail}` : "."}`
                  );
                }
              } catch (err) {
                vscode.window.showErrorMessage(`Workspace initialization error: ${err.message}`);
              }
            }
          );
          await vscode.commands.executeCommand("v86.openTerminal");
        }
      } else {
        // Bare /root launch: still inject cached GitHub credentials silently if available
        if (ghToken) {
          await vmRpc("exec", { cmd: buildInitCmd() }).catch(() => {});
        }
        vscode.window.showInformationMessage("Mounting default /root workspace in Alpine VM...");
        await vscode.commands.executeCommand("v86.openTerminal");
      }

      vscode.workspace.updateWorkspaceFolders(0, 0, {
        uri: vscode.Uri.parse(`alpine:${mountPath}`),
        name: displayName
      });
    })
  );

  // --- Status Bar Buttons & Snapshot Commands ---
  const saveStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  saveStatusBtn.text = "$(save) Save v86";
  saveStatusBtn.tooltip = "Save current Alpine Linux VM state to browser storage (OPFS)";
  saveStatusBtn.command = "v86.saveSnapshot";
  saveStatusBtn.show();

  const resetStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    99
  );
  resetStatusBtn.text = "$(refresh) Reset v86";
  resetStatusBtn.tooltip = "Discard saved progress and reset VM to default lab snapshot";
  resetStatusBtn.command = "v86.resetSnapshot";
  resetStatusBtn.show();

  context.subscriptions.push(saveStatusBtn, resetStatusBtn);

  const terminalStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    98
  );
  terminalStatusBtn.text = "$(device-desktop) v86 Display";
  terminalStatusBtn.tooltip = "Toggle Alpine Linux Raw Display";
  terminalStatusBtn.command = "v86.toggleDisplay";
  terminalStatusBtn.show();

  context.subscriptions.push(
    terminalStatusBtn,
    vscode.commands.registerCommand("v86.toggleDisplay", () => {
      bridge.postMessage({ target: "v86-host", action: "toggleDisplay" });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.saveSnapshot", async () => {
      // Save any dirty open editor tabs first so disk changes are flushed
      await vscode.workspace.saveAll(false);

      saveStatusBtn.text = "$(sync~spin) Saving VM...";
      try {
        const res = await vmRpc("saveSnapshot", {}, 30000);
        const mb = ((res.bytes || 0) / (1024 * 1024)).toFixed(1);
        saveStatusBtn.text = "$(check) Saved";
        vscode.window.showInformationMessage(`Alpine VM state saved (${mb} MB).`);
      } catch (err) {
        saveStatusBtn.text = "$(error) Save Failed";
        vscode.window.showErrorMessage(`Failed to save VM state: ${err.message}`);
      } finally {
        setTimeout(() => {
          saveStatusBtn.text = "$(save) Save v86";
        }, 3000);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.resetSnapshot", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Reset the Alpine VM to its original snapshot? All unsaved files and installed packages in the VM will be lost.",
        { modal: true },
        "Reset VM"
      );
      if (choice !== "Reset VM") return;

      resetStatusBtn.text = "$(sync~spin) Resetting...";
      try {
        await vmRpc("resetSnapshot", {}, 10000);
        // Reload the VS Code window after the iframe deletes OPFS and reloads
        setTimeout(() => {
          vscode.commands.executeCommand("workbench.action.reloadWindow");
        }, 500);
      } catch (err) {
        resetStatusBtn.text = "$(refresh) Reset v86";
        vscode.window.showErrorMessage(`Failed to reset VM: ${err.message}`);
      }
    })
  );

  const waitForVm = async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const status = await vmRpc("getStatus", {}, 2000);
        if (status.ready) {
          vscode.commands.executeCommand("v86.mountWorkspace");
          return;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  waitForVm();
}

function deactivate() {}

module.exports = { activate, deactivate };