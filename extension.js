const vscode = require("vscode");

// --- 1. BroadcastChannel RPC & Stream Client ---
const bridge = new BroadcastChannel("v86-bridge");
const pendingRpc = new Map();
const serial0Listeners = new Set();

bridge.onmessage = (event) => {
  const msg = event.data;
  if (msg?.source !== "v86-vm") return;

  // Handle streaming ttyS0 output for any open VS Code terminals
  if (msg.type === "serial0-output") {
    for (const listener of serial0Listeners) {
      listener(msg.data);
    }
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
  return `'${str.replace(/'/g, "'\\''")}'`;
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
    vscode.commands.registerCommand("v86.mountWorkspace", async () => {      

      let search = '?repo=env3d-lessons/sql-json';
      let href = 'https://example.com/#repo=env3d-lessons/sql-json';

      try {
        const res = await vmRpc("getLocation");
        search = res.search ?? "";
        href = res.href || href;
      } catch (error) {
        console.log("[v86] Error occurred while fetching location:", error);
      }

      console.log("[v86] Mounting workspace in Alpine VM... Search:", search, "Href:", href);
      const urlParams = new URLSearchParams(search);      
      const hashParams = new URLSearchParams(new URL(href).hash.replace(/^#/, ""));

      const rawRepo = (urlParams.get("repo") || hashParams.get("repo") || "").trim();

      let mountPath = "/root";
      let displayName = "Alpine (/root)";

      if (rawRepo && rawRepo !== "/root") {
        // Accept either full URL ("https://github.com/owner/repo.git") or slug ("owner/repo")
        const cleaned = rawRepo.replace(/\.git\/?$/, "").replace(/^https?:\/\/github\.com\//, "");
        const parts = cleaned.split("/").filter(Boolean);

        if (parts.length >= 2) {
          const owner = parts[0];
          const repoName = parts[1];
          const repoUrl = `https://github.com/${owner}/${repoName}.git`;
          mountPath = `/root/${repoName}`;
          displayName = repoName;

          const safeRepo = repoName.replace(/[^a-zA-Z0-9._-]/g, "_");
          const sentinel = `/tmp/.clone_done_${safeRepo}`;

          // 1. Log in as root on ttyS0 if still at the getty login prompt
          const { output: ttyState } = await vmRpc("exec", {
            cmd: "ps | grep -q '[t]tyS0' && printf LOGIN || printf READY"
          }).catch(() => ({ output: "" }));

          if ((ttyState || "").trim() === "LOGIN") {
            await vmRpc("sendSerial0", { data: "root\r" }).catch(() => {});
            await new Promise((r) => setTimeout(r, 400));
          }

          // 2. Check if this repo's sentinel already exists
          const { output: sentinelState } = await vmRpc("exec", {
            cmd: `[ -f ${shQuote(sentinel)} ] && printf DONE || printf PENDING`
          }).catch(() => ({ output: "" }));

          if ((sentinelState || "").trim() === "PENDING") {
            vscode.window.showInformationMessage(`Cloning ${owner}/${repoName} in Alpine VM...`);

            // 3. Clone and cd on ttyS0, touching the repo-specific sentinel when done
            const cloneCmd =
              `cd /root && ` +
              `([ -d ${shQuote(repoName)} ] || git clone ${shQuote(repoUrl)} ${shQuote(repoName)}) && ` +
              `cd ${shQuote(mountPath)} ; touch ${shQuote(sentinel)}\r`;

            await vmRpc("sendSerial0", { data: cloneCmd }).catch(() => {});

            // 4. Wait via ttyS1 until git clone finishes before mounting the folder
            for (let i = 0; i < 60; i++) {
              await new Promise((r) => setTimeout(r, 500));
              const { output } = await vmRpc("exec", {
                cmd: `[ -f ${shQuote(sentinel)} ] && printf DONE`
              }).catch(() => ({ output: "" }));
              if ((output || "").trim() === "DONE") break;
            }
          }
        } else {
          vscode.window.showErrorMessage("Invalid repo URL or owner/repo slug; mounting /root.");
        }
      } else {
        vscode.window.showInformationMessage("Mounting default /root workspace in Alpine VM...");
      }

      vscode.workspace.updateWorkspaceFolders(0, 0, {
        uri: vscode.Uri.parse(`alpine:${mountPath}`),
        name: displayName
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.openTerminal", () => {
      const term = vscode.window.createTerminal({
        name: "Alpine Linux",
        pty: createAlpinePty()
      });
      term.show();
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
          saveStatusBtn.text = "$(save) Save VM";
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
        resetStatusBtn.text = "$(refresh) Reset VM";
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
          vscode.commands.executeCommand("v86.openTerminal");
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