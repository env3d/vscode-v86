var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// src/bridgeClient.js
var require_bridgeClient = __commonJS({
  "src/bridgeClient.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var bridge2 = new BroadcastChannel("v86-bridge");
    var pendingRpc = /* @__PURE__ */ new Map();
    var serial0Listeners = /* @__PURE__ */ new Set();
    function attachBridgeRouter2(processChunk2) {
      bridge2.onmessage = (event) => {
        const msg = event.data;
        if (msg?.source !== "v86-vm") return;
        if (msg.type === "serial0-output") {
          processChunk2(msg.data, (cleanText) => {
            for (const listener of serial0Listeners) {
              listener(cleanText);
            }
          });
          return;
        }
        if (msg.id) {
          const entry = pendingRpc.get(msg.id);
          if (entry) {
            pendingRpc.delete(msg.id);
            if (msg.ok) entry.resolve(msg);
            else entry.reject(new Error(msg.error || "VM RPC error"));
          }
        }
      };
    }
    function vmRpc(action, payload = {}, timeoutMs = 15e3) {
      const id = Math.random().toString(36).slice(2, 10);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`VM RPC timeout: ${action}`));
        }, timeoutMs);
        pendingRpc.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });
        bridge2.postMessage({ target: "v86-vm", id, action, ...payload });
      });
    }
    async function runInSerial0(cmd) {
      const existing = vscode2.window.terminals.find((t) => t.name === "Alpine Linux");
      if (existing) {
        existing.show();
      } else {
        await vscode2.commands.executeCommand("v86.openTerminal");
      }
      await vmRpc("sendSerial0", {
        data: `\r${cmd}\r`,
        focus: true
      });
    }
    function shQuote(str) {
      return `'${String(str).replace(/'/g, "'\\''")}'`;
    }
    module2.exports = {
      bridge: bridge2,
      serial0Listeners,
      attachBridgeRouter: attachBridgeRouter2,
      vmRpc,
      shQuote,
      runInSerial0
    };
  }
});

// src/hostCommand.js
var require_hostCommand = __commonJS({
  "src/hostCommand.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { bridge: bridge2 } = require_bridgeClient();
    var OSC_START = "\x1B]777;";
    var OSC_END = "\x07";
    var MAX_BUFFER_LEN = 65536;
    var activeBus = null;
    var oscBuffer = "";
    function setHostCommandBus2(bus) {
      activeBus = bus;
    }
    function partialPrefixLength(str, prefix) {
      const maxCheck = Math.min(str.length, prefix.length - 1);
      for (let len = maxCheck; len > 0; len--) {
        if (str.endsWith(prefix.slice(0, len))) return len;
      }
      return 0;
    }
    function processChunk2(chunk, onCleanText, bus = activeBus) {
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
    function waitForInitDone(fallbackPath = "/root", timeoutMs = 3e4) {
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
    var HostCommandBus2 = class {
      constructor() {
        this._handlers = /* @__PURE__ */ new Map();
      }
      register(command, handler) {
        if (!this._handlers.has(command)) {
          this._handlers.set(command, /* @__PURE__ */ new Set());
        }
        this._handlers.get(command).add(handler);
        return new vscode2.Disposable(() => {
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
    };
    function registerDefaultHostCommands2(bus) {
      return [
        bus.register("INIT_DONE", (_payload, rawPayload) => {
          const mountPath = (rawPayload || "").trim();
          if (mountPath) {
            console.log(`[v86] INIT_DONE received for ${mountPath}`);
          }
        }),
        bus.register("SHOW_DISPLAY", () => {
          bridge2.postMessage({ target: "v86-host", action: "toggleDisplay" });
        }),
        bus.register("SAVE_SNAPSHOT", () => {
          vscode2.commands.executeCommand("v86.saveSnapshot");
        }),
        bus.register("NOTIFY", (payload) => {
          const text = typeof payload === "object" ? payload.message : String(payload);
          if (text) vscode2.window.showInformationMessage(text);
        }),
        bus.register("SAVE_GIT_CREDS", (payload) => {
          if (payload && typeof payload === "object" && payload.token) {
            bridge2.postMessage({
              target: "v86-host",
              action: "saveGitCreds",
              creds: payload
            });
          }
          vscode2.window.showInformationMessage("GitHub credentials saved");
        }),
        bus.register("CLEAR_GIT_CREDS", () => {
          bridge2.postMessage({ target: "v86-host", action: "clearGitCreds" });
          vscode2.window.showInformationMessage("GitHub credentials cleared");
        }),
        bus.register("COPY_CLIPBOARD", async (payload, rawPayload) => {
          const code = typeof payload === "object" && payload !== null ? (payload.code || "").trim() : String(payload ?? rawPayload ?? "").trim();
          if (!code) return;
          const message = typeof payload === "object" && payload !== null && payload.message ? payload.message : `Code copied to clipboard: ${code}`;
          await vscode2.env.clipboard.writeText(code);
          console.log(`[v86] ${message} (${code})`);
          vscode2.window.showInformationMessage(message);
        }),
        bus.register("REPORT_GRADE", async (payload, rawPayload) => {
          const body = typeof payload === "string" ? payload : JSON.stringify(payload ?? rawPayload);
          try {
            const res = await fetch("https://test.jmadar.workers.dev/update-grade", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body
            });
            const text = await res.text();
            if (res.ok) {
              vscode2.window.showInformationMessage("Grade submitted to LMS.");
            } else {
              vscode2.window.showWarningMessage(`Grade submission failed (${res.status}): ${text}`);
            }
          } catch (err) {
            vscode2.window.showErrorMessage(`Grade submission error: ${err.message}`);
          }
        })
      ];
    }
    module2.exports = {
      HostCommandBus: HostCommandBus2,
      registerDefaultHostCommands: registerDefaultHostCommands2,
      setHostCommandBus: setHostCommandBus2,
      processChunk: processChunk2,
      waitForInitDone
    };
  }
});

// src/alpineFs.js
var require_alpineFs = __commonJS({
  "src/alpineFs.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { vmRpc, shQuote } = require_bridgeClient();
    var AlpineFileSystemProvider2 = class {
      constructor() {
        this._emitter = new vscode2.EventEmitter();
        this.onDidChangeFile = this._emitter.event;
      }
      watch() {
        return new vscode2.Disposable(() => {
        });
      }
      async stat(uri) {
        const p = uri.path || "/";
        const cmd = `if [ -d ${shQuote(p)} ]; then printf 'DIR 0 0\\n'; elif [ -f ${shQuote(p)} ]; then printf 'FILE %s %s\\n' "$(wc -c < ${shQuote(p)})" "$(date -r ${shQuote(p)} +%s 2>/dev/null || echo 0)"; else printf 'MISSING\\n'; fi`;
        const { output } = await vmRpc("exec", { cmd });
        const line = (output || "").trim();
        if (line === "MISSING" || !line) {
          throw vscode2.FileSystemError.FileNotFound(uri);
        }
        const [kind, sizeStr, mtimeStr] = line.split(/\s+/);
        const mtime = (Number(mtimeStr) || 0) * 1e3;
        return {
          type: kind === "DIR" ? vscode2.FileType.Directory : vscode2.FileType.File,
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
          throw vscode2.FileSystemError.FileNotADirectory(uri);
        }
        const entries = [];
        for (const line of (output || "").split("\n")) {
          if (!line.trim()) continue;
          const [tag, ...rest] = line.split("	");
          const name = rest.join("	");
          if (!name) continue;
          entries.push([
            name,
            tag === "D" ? vscode2.FileType.Directory : vscode2.FileType.File
          ]);
        }
        return entries;
      }
      async createDirectory(uri) {
        await vmRpc("exec", { cmd: `mkdir -p ${shQuote(uri.path)}` });
        this._fireSoon({ type: vscode2.FileChangeType.Created, uri });
      }
      async readFile(uri) {
        const cmd = `[ -f ${shQuote(uri.path)} ] && base64 ${shQuote(uri.path)} || printf '__MISSING__'`;
        const { output } = await vmRpc("exec", { cmd });
        const trimmed = (output || "").trim();
        if (trimmed === "__MISSING__") {
          throw vscode2.FileSystemError.FileNotFound(uri);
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
          throw vscode2.FileSystemError.FileNotFound(uri);
        }
        if (exists && options.create && !options.overwrite) {
          throw vscode2.FileSystemError.FileExists(uri);
        }
        let bin = "";
        for (let i = 0; i < content.length; i++) bin += String.fromCharCode(content[i]);
        const b64 = btoa(bin);
        await vmRpc("exec", {
          cmd: `mkdir -p "$(dirname ${shQuote(p)})" && printf '%s' '${b64}' | base64 -d > ${shQuote(p)}`
        });
        this._fireSoon({
          type: exists ? vscode2.FileChangeType.Changed : vscode2.FileChangeType.Created,
          uri
        });
      }
      async delete(uri, options) {
        const flag = options.recursive ? "-rf" : "-f";
        await vmRpc("exec", { cmd: `rm ${flag} ${shQuote(uri.path)}` });
        this._fireSoon({ type: vscode2.FileChangeType.Deleted, uri });
      }
      async rename(oldUri, newUri, options) {
        if (!options.overwrite) {
          const { output } = await vmRpc("exec", {
            cmd: `[ -e ${shQuote(newUri.path)} ] && printf 'EXISTS' || printf 'OK'`
          });
          if ((output || "").trim() === "EXISTS") {
            throw vscode2.FileSystemError.FileExists(newUri);
          }
        }
        await vmRpc("exec", {
          cmd: `mkdir -p "$(dirname ${shQuote(newUri.path)})" && mv -f ${shQuote(oldUri.path)} ${shQuote(newUri.path)}`
        });
        this._fireSoon(
          { type: vscode2.FileChangeType.Deleted, uri: oldUri },
          { type: vscode2.FileChangeType.Created, uri: newUri }
        );
      }
      _fireSoon(...events) {
        this._emitter.fire(events);
      }
    };
    module2.exports = {
      AlpineFileSystemProvider: AlpineFileSystemProvider2
    };
  }
});

// src/alpinePty.js
var require_alpinePty = __commonJS({
  "src/alpinePty.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { serial0Listeners, vmRpc, bridge: bridge2 } = require_bridgeClient();
    function createAlpinePty() {
      const writeEmitter = new vscode2.EventEmitter();
      const closeEmitter = new vscode2.EventEmitter();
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
            }).catch(() => {
            });
          }
          vmRpc("sendSerial0", { data: "\r" }).catch(() => {
          });
        },
        close() {
          serial0Listeners.delete(onSerial0);
        },
        handleInput(data) {
          vmRpc("sendSerial0", { data }).catch(() => {
          });
          if (data && (data.includes("\r") || data.includes("\n"))) {
            bridge2.dispatchEvent(new Event("v86:refresh"));
          }
        },
        setDimensions(dimensions) {
          vmRpc("resize", {
            cols: dimensions.columns,
            rows: dimensions.rows
          }).catch(() => {
          });
        }
      };
    }
    function registerTerminalCommands2(context) {
      context.subscriptions.push(
        vscode2.window.registerTerminalProfileProvider("v86.alpineProfile", {
          provideTerminalProfile() {
            return new vscode2.TerminalProfile({
              name: "Alpine Linux",
              pty: createAlpinePty()
            });
          }
        }),
        vscode2.commands.registerCommand("v86.openTerminal", () => {
          const term = vscode2.window.createTerminal({
            name: "Alpine Linux",
            pty: createAlpinePty()
          });
          term.show();
          return term;
        })
      );
    }
    module2.exports = {
      createAlpinePty,
      registerTerminalCommands: registerTerminalCommands2
    };
  }
});

// src/workspaceInit.js
var require_workspaceInit = __commonJS({
  "src/workspaceInit.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { vmRpc, shQuote } = require_bridgeClient();
    var { waitForInitDone } = require_hostCommand();
    function registerWorkspaceCommands2(context, fsProvider) {
      let isMounting = false;
      const openOrRevealAlpineTerminal = async () => {
        const existing = vscode2.window.terminals.find((t) => t.name === "Alpine Linux");
        if (existing) {
          existing.show();
          return existing;
        }
        return await vscode2.commands.executeCommand("v86.openTerminal");
      };
      context.subscriptions.push(
        vscode2.commands.registerCommand("v86.mountWorkspace", async () => {
          if (isMounting) {
            await openOrRevealAlpineTerminal();
            return;
          }
          isMounting = true;
          try {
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
            const displayName = repoName ? subDir ? `${repoName}/${subDir}` : repoName : "Alpine (/root)";
            const buildInitCmd = () => {
              const args = [];
              if (repoSlug) args.push(`--repo ${shQuote(repoSlug)}`);
              if (template) args.push(`--template ${shQuote(template)}`);
              if (contextCode) args.push(`--context ${shQuote(contextCode)}`);
              if (subDir) args.push(`--subdir ${shQuote(subDir)}`);
              if (ghToken) args.push(`--token ${shQuote(ghToken)}`);
              if (ghName) args.push(`--git-name ${shQuote(ghName)}`);
              if (ghEmail) args.push(`--git-email ${shQuote(ghEmail)}`);
              return `HOME=/root /usr/local/bin/v86-init ${args.join(" ")}`;
            };
            if (repoSlug) {
              const initCmd = buildInitCmd();
              const { output: ttyState } = await vmRpc("exec", {
                cmd: "ps | grep -q '[t]tyS0' && printf LOGIN || printf READY"
              }).catch(() => ({ output: "" }));
              if ((ttyState || "").trim() === "LOGIN") {
                await vscode2.window.withProgress(
                  {
                    location: vscode2.ProgressLocation.Notification,
                    title: `Mounting workspace ${displayName} in Alpine VM...`,
                    cancellable: false
                  },
                  async () => {
                    await openOrRevealAlpineTerminal();
                    await new Promise((r) => setTimeout(r, 200));
                    const initDonePromise = waitForInitDone(mountPath, 3e4);
                    await vmRpc("sendSerial0", { data: "root\r" }).catch(() => {
                    });
                    await new Promise((r) => setTimeout(r, 400));
                    await vmRpc("sendSerial0", {
                      data: ` ${initCmd} && cd ${shQuote(mountPath)}\r`
                    }).catch(() => {
                    });
                    mountPath = await initDonePromise;
                  }
                );
              } else {
                await vscode2.window.withProgress(
                  {
                    location: vscode2.ProgressLocation.Notification,
                    title: `Restoring workspace (untested) ${displayName}...`,
                    cancellable: false
                  },
                  async () => {
                    try {
                      await openOrRevealAlpineTerminal();
                      const { output } = await vmRpc("exec", { cmd: initCmd }, 3e4);
                      const match = (output || "").match(/\x1b\]777;INIT_DONE:([^\x07]+)\x07/);
                      if (match?.[1]) {
                        mountPath = match[1].trim();
                      } else {
                        const errDetail = (output || "").replace(/\x1b\][^\x07]*\x07/g, "").trim();
                        vscode2.window.showErrorMessage(
                          `Workspace initialization failed${errDetail ? `: ${errDetail}` : "."}`
                        );
                      }
                    } catch (err) {
                      vscode2.window.showErrorMessage(`Workspace initialization error: ${err.message}`);
                    }
                  }
                );
              }
            } else {
              await vscode2.window.withProgress(
                {
                  location: vscode2.ProgressLocation.Notification,
                  title: "Mounting default /root workspace in Alpine VM...",
                  cancellable: false
                },
                async () => {
                  if (ghToken) {
                    await vmRpc("exec", { cmd: buildInitCmd() }).catch(() => {
                    });
                  }
                  await openOrRevealAlpineTerminal();
                }
              );
            }
            vscode2.workspace.updateWorkspaceFolders(0, 0, {
              uri: vscode2.Uri.parse(`alpine:${mountPath}`),
              name: displayName
            });
            fsProvider?._fireSoon?.({
              type: vscode2.FileChangeType.Changed,
              uri: vscode2.Uri.parse(`alpine:${mountPath}`)
            });
          } finally {
            isMounting = false;
          }
        })
      );
      const waitForVm = async () => {
        for (let i = 0; i < 60; i++) {
          try {
            const status = await vmRpc("getStatus", {}, 2e3);
            if (status.ready) {
              await vscode2.commands.executeCommand("v86.mountWorkspace");
              return;
            }
          } catch (error) {
            console.error(`[v86] VM status check ${i + 1}/60 failed:`, error.message);
          }
          await new Promise((r) => setTimeout(r, 500));
        }
        vscode2.window.showWarningMessage("Timed out waiting for Alpine VM to become ready.");
      };
      waitForVm();
    }
    module2.exports = {
      registerWorkspaceCommands: registerWorkspaceCommands2
    };
  }
});

// src/statusBarCommands.js
var require_statusBarCommands = __commonJS({
  "src/statusBarCommands.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { bridge: bridge2, vmRpc } = require_bridgeClient();
    function registerStatusBarCommands2(context) {
      const saveStatusBtn = vscode2.window.createStatusBarItem(
        vscode2.StatusBarAlignment.Right,
        100
      );
      saveStatusBtn.text = "$(save) Save v86";
      saveStatusBtn.tooltip = "Save current Alpine Linux VM state to browser storage (OPFS)";
      saveStatusBtn.command = "v86.saveSnapshot";
      saveStatusBtn.show();
      const resetStatusBtn = vscode2.window.createStatusBarItem(
        vscode2.StatusBarAlignment.Right,
        99
      );
      resetStatusBtn.text = "$(refresh) Reset v86";
      resetStatusBtn.tooltip = "Discard saved progress and reset VM to default lab snapshot";
      resetStatusBtn.command = "v86.resetSnapshot";
      resetStatusBtn.show();
      const terminalStatusBtn = vscode2.window.createStatusBarItem(
        vscode2.StatusBarAlignment.Right,
        98
      );
      terminalStatusBtn.text = "$(device-desktop) v86 Display";
      terminalStatusBtn.tooltip = "Toggle Alpine Linux Raw Display";
      terminalStatusBtn.command = "v86.toggleDisplay";
      terminalStatusBtn.show();
      context.subscriptions.push(
        saveStatusBtn,
        resetStatusBtn,
        terminalStatusBtn,
        vscode2.commands.registerCommand("v86.toggleDisplay", () => {
          bridge2.postMessage({ target: "v86-host", action: "toggleDisplay" });
        }),
        vscode2.commands.registerCommand("v86.saveSnapshot", async () => {
          await vscode2.workspace.saveAll(false);
          saveStatusBtn.text = "$(sync~spin) Saving VM...";
          try {
            const res = await vmRpc("saveSnapshot", {}, 3e4);
            const mb = ((res.bytes || 0) / (1024 * 1024)).toFixed(1);
            saveStatusBtn.text = "$(check) Saved";
            vscode2.window.showInformationMessage(`Alpine VM state saved (${mb} MB).`);
          } catch (err) {
            saveStatusBtn.text = "$(error) Save Failed";
            vscode2.window.showErrorMessage(`Failed to save VM state: ${err.message}`);
          } finally {
            setTimeout(() => {
              saveStatusBtn.text = "$(save) Save v86";
            }, 3e3);
          }
        }),
        vscode2.commands.registerCommand("v86.resetSnapshot", async () => {
          const choice = await vscode2.window.showWarningMessage(
            "Reset the Alpine VM to its original snapshot? All unsaved files and installed packages in the VM will be lost.",
            { modal: true },
            "Reset VM"
          );
          if (choice !== "Reset VM") return;
          resetStatusBtn.text = "$(sync~spin) Resetting...";
          try {
            await vmRpc("resetSnapshot", {}, 1e4);
            setTimeout(() => {
              vscode2.commands.executeCommand("workbench.action.reloadWindow");
            }, 500);
          } catch (err) {
            resetStatusBtn.text = "$(refresh) Reset v86";
            vscode2.window.showErrorMessage(`Failed to reset VM: ${err.message}`);
          }
        })
      );
    }
    module2.exports = {
      registerStatusBarCommands: registerStatusBarCommands2
    };
  }
});

// src/alpineScm.js
var require_alpineScm = __commonJS({
  "src/alpineScm.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { vmRpc, runInSerial0, shQuote } = require_bridgeClient();
    function getAlpineRepoUri() {
      const folder = vscode2.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
      return folder ? folder.uri : vscode2.Uri.parse("alpine:/root");
    }
    function toRelPath(repoRootPath, uri) {
      const root = repoRootPath.replace(/\/+$/, "") || "/";
      const p = uri.path || "/";
      if (root === "/") return p.replace(/^\/+/, "");
      return p.startsWith(root + "/") ? p.slice(root.length + 1) : p.replace(/^\/+/, "");
    }
    function registerAlpineScm2(context) {
      const rootUri = getAlpineRepoUri();
      const sc = vscode2.scm.createSourceControl("alpine-git", "Alpine Git", rootUri);
      sc.inputBox.placeholder = "Commit message for Alpine repo";
      const stagedGroup = sc.createResourceGroup("staged", "Staged Changes");
      const changesGroup = sc.createResourceGroup("workingTree", "Changes");
      async function refresh() {
        const activeRoot = getAlpineRepoUri();
        const cwd = activeRoot.path || "/root";
        try {
          const { output } = await vmRpc("exec", {
            cmd: `cd ${shQuote(cwd)} && git status --porcelain=v1 2>/dev/null || true`
          });
          const staged = [];
          const changes = [];
          for (const line of (output || "").split("\n")) {
            if (!line || line.length < 4) continue;
            const indexStatus = line[0];
            const workTreeStatus = line[1];
            const rawPath = line.slice(3).trim();
            const relPath = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop() : rawPath;
            const base = cwd.replace(/\/+$/, "");
            const fileUri = vscode2.Uri.parse(`alpine:${base}/${relPath}`);
            if (indexStatus !== " " && indexStatus !== "?") {
              staged.push({ resourceUri: fileUri });
            }
            if (workTreeStatus !== " " || indexStatus === "?") {
              changes.push({ resourceUri: fileUri });
            }
          }
          stagedGroup.resourceStates = staged;
          changesGroup.resourceStates = changes;
        } catch {
          stagedGroup.resourceStates = [];
          changesGroup.resourceStates = [];
        }
      }
      context.subscriptions.push(
        sc,
        stagedGroup,
        changesGroup,
        vscode2.commands.registerCommand("v86.scm.refresh", () => refresh()),
        vscode2.commands.registerCommand("v86.scm.stage", async (resourceState) => {
          if (!resourceState?.resourceUri) return;
          const cwd = getAlpineRepoUri().path || "/root";
          const rel = toRelPath(cwd, resourceState.resourceUri);
          await runInSerial0(`cd ${shQuote(cwd)} && git add -- ${shQuote(rel)}`);
          setTimeout(() => refresh(), 600);
        }),
        vscode2.commands.registerCommand("v86.scm.unstage", async (resourceState) => {
          if (!resourceState?.resourceUri) return;
          const cwd = getAlpineRepoUri().path || "/root";
          const rel = toRelPath(cwd, resourceState.resourceUri);
          await runInSerial0(`cd ${shQuote(cwd)} && git reset HEAD -- ${shQuote(rel)}`);
          setTimeout(() => refresh(), 600);
        }),
        vscode2.commands.registerCommand("v86.scm.commit", async () => {
          const msg = (sc.inputBox.value || "").trim();
          if (!msg) {
            vscode2.window.showWarningMessage("Enter a commit message first.");
            return;
          }
          const cwd = getAlpineRepoUri().path || "/root";
          await runInSerial0(`cd ${shQuote(cwd)} && git commit -m ${shQuote(msg)}`);
          sc.inputBox.value = "";
          setTimeout(() => refresh(), 800);
        }),
        vscode2.commands.registerCommand("v86.scm.push", async () => {
          const cwd = getAlpineRepoUri().path || "/root";
          await runInSerial0(`cd ${shQuote(cwd)} && git push`);
          setTimeout(() => refresh(), 1500);
        }),
        vscode2.workspace.onDidChangeWorkspaceFolders(() => refresh())
      );
      refresh();
      return { refresh };
    }
    module2.exports = { registerAlpineScm: registerAlpineScm2 };
  }
});

// src/alpineRun.js
var require_alpineRun = __commonJS({
  "src/alpineRun.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { runInSerial0, shQuote } = require_bridgeClient();
    function getAlpineRepoDir() {
      const folder = vscode2.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
      return folder ? folder.uri.path : "/root";
    }
    function getRunnerCommand(filePath, quotedTarget) {
      const lower = filePath.toLowerCase();
      if (lower.endsWith(".py")) {
        return `python3 ${quotedTarget}`;
      }
      if (lower.endsWith(".sh")) {
        return `bash ${quotedTarget}`;
      }
      return null;
    }
    function registerAlpineRun2(context) {
      context.subscriptions.push(
        vscode2.commands.registerCommand("v86.runScript", async () => {
          const editor = vscode2.window.activeTextEditor;
          const uri = editor?.document.uri;
          if (!uri || uri.scheme !== "alpine") {
            vscode2.window.showWarningMessage("Open a .py or .sh file in the Alpine workspace to run it.");
            return;
          }
          const cwd = getAlpineRepoDir();
          const filePath = uri.path;
          const relPath = filePath.startsWith(cwd + "/") ? filePath.slice(cwd.length + 1) : filePath;
          const runnerCmd = getRunnerCommand(filePath, shQuote(relPath));
          if (!runnerCmd) {
            vscode2.window.showWarningMessage("Only .py and .sh files are supported by the Alpine runner.");
            return;
          }
          await editor.document.save();
          await runInSerial0(`cd ${shQuote(cwd)} && ${runnerCmd}`);
        })
      );
    }
    module2.exports = { registerAlpineRun: registerAlpineRun2 };
  }
});

// src/alpineSearchView.js
var require_alpineSearchView = __commonJS({
  "src/alpineSearchView.js"(exports2, module2) {
    var vscode2 = require("vscode");
    var { runInSerial0, shQuote } = require_bridgeClient();
    function escapeSedPattern(str, isRegex) {
      if (isRegex) {
        return String(str).replace(/\//g, "\\/");
      }
      return String(str).replace(/[[\.*^$()+?{|}\/]/g, "\\$&");
    }
    function escapeSedReplacement(str) {
      return String(str).replace(/[\\/&]/g, "\\$&");
    }
    function getDefaultFolder() {
      const folder = vscode2.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
      return folder?.uri?.path || "/root";
    }
    function buildSearchCommand({ targetDir, query, caseSensitive, isRegex, fileGlob }) {
      const dir = (targetDir || "/root").trim() || "/root";
      const nameFilter = (fileGlob || "").trim() ? ` -name ${shQuote(fileGlob.trim())}` : "";
      const grepFlags = [
        "-rnII",
        caseSensitive ? "" : "-i",
        isRegex ? "-E" : "-F"
      ].filter(Boolean).join(" ");
      return `find ${shQuote(dir)} -path '*/.git' -prune -o -path '*/node_modules' -prune -o -type f${nameFilter} -exec grep ${grepFlags} -e ${shQuote(query)} {} +`;
    }
    function buildReplaceCommand({
      targetDir,
      query,
      replacement,
      caseSensitive,
      isRegex,
      fileGlob,
      dryRun
    }) {
      const dir = (targetDir || "/root").trim() || "/root";
      const nameFilter = (fileGlob || "").trim() ? ` -name ${shQuote(fileGlob.trim())}` : "";
      const pat = escapeSedPattern(query, isRegex);
      const rep = escapeSedReplacement(replacement ?? "");
      const sedFlags = caseSensitive ? "g" : "gi";
      const sedExpr = `s/${pat}/${rep}/${sedFlags}`;
      if (dryRun) {
        const grepFlags = ["-rnII", caseSensitive ? "" : "-i", isRegex ? "-E" : "-F"].filter(Boolean).join(" ");
        return `find ${shQuote(dir)} -path '*/.git' -prune -o -path '*/node_modules' -prune -o -type f${nameFilter} -exec grep -l ${grepFlags} -e ${shQuote(query)} {} + | xargs -r sed -n ${shQuote(sedExpr + "p")}`;
      }
      const script = `for f in "$@"; do sed ${shQuote(sedExpr)} "$f" > "$f.v86tmp" && mv "$f.v86tmp" "$f"; done`;
      return `find ${shQuote(dir)} -path '*/.git' -prune -o -path '*/node_modules' -prune -o -type f${nameFilter} -exec sh -c ${shQuote(script)} _ {} +`;
    }
    var AlpineSearchViewProvider = class {
      constructor() {
        this._view = null;
      }
      resolveWebviewView(webviewView) {
        this._view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this._getHtml(getDefaultFolder());
        webviewView.webview.onDidReceiveMessage(async (msg) => {
          if (!msg || typeof msg !== "object") return;
          const query = msg.query || "";
          if (!query.trim()) {
            webviewView.webview.postMessage({
              type: "commandPreview",
              command: "# Enter a search pattern first"
            });
            return;
          }
          const cmd = msg.type === "replace" ? buildReplaceCommand(msg) : buildSearchCommand(msg);
          webviewView.webview.postMessage({
            type: "commandPreview",
            command: cmd
          });
          if (msg.runInConsole !== false) {
            await runInSerial0(cmd);
          }
        });
      }
      _getHtml(defaultPath) {
        const safeDefaultPath = String(defaultPath).replace(/"/g, "&quot;");
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      padding: 10px;
      margin: 0;
    }
    .field { margin-bottom: 8px; }
    label {
      display: block;
      font-size: 11px;
      opacity: 0.85;
      margin-bottom: 3px;
    }
    input[type="text"] {
      width: 100%;
      box-sizing: border-box;
      padding: 5px 7px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 2px;
    }
    .opts {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 11px;
      margin-bottom: 10px;
    }
    .opts label {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin: 0;
      cursor: pointer;
    }
    .actions {
      display: flex;
      gap: 6px;
      margin-bottom: 10px;
    }
    button {
      flex: 1;
      padding: 5px 8px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 2px;
      cursor: pointer;
      font-size: 12px;
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button:hover { opacity: 0.92; }
    pre {
      background: var(--vscode-textCodeBlock-background);
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.25));
      padding: 8px;
      border-radius: 3px;
      white-space: pre-wrap;
      word-break: break-all;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      margin: 0;
    }
  </style>
</head>
<body>
  <div class="field">
    <label for="query">Search</label>
    <input id="query" type="text" placeholder="Search text or pattern..." />
  </div>
  <div class="field">
    <label for="replacement">Replace</label>
    <input id="replacement" type="text" placeholder="Replacement text..." />
  </div>
  <div class="field">
    <label for="targetDir">Folder</label>
    <input id="targetDir" type="text" value="${safeDefaultPath}" />
  </div>
  <div class="field">
    <label for="fileGlob">Files to include (e.g. *.py)</label>
    <input id="fileGlob" type="text" placeholder="*.py, *.sh, etc." />
  </div>
  <div class="opts">
    <label><input id="caseSensitive" type="checkbox" /> Match Case</label>
    <label><input id="isRegex" type="checkbox" /> Regex</label>
    <label><input id="dryRun" type="checkbox" checked /> Preview Replace</label>
    <label><input id="runInConsole" type="checkbox" checked /> Send to Terminal</label>
  </div>
  <div class="actions">
    <button id="searchBtn" type="button">Search (find/grep)</button>
    <button id="replaceBtn" class="secondary" type="button">Replace (find/sed)</button>
  </div>
  <pre id="cmdPreview"># Generated find / grep / sed command will appear here</pre>

  <script>
    const vscodeApi = acquireVsCodeApi();
    const previewEl = document.getElementById("cmdPreview");

    function collectPayload(type) {
      return {
        type,
        query: document.getElementById("query").value,
        replacement: document.getElementById("replacement").value,
        targetDir: document.getElementById("targetDir").value,
        fileGlob: document.getElementById("fileGlob").value,
        caseSensitive: document.getElementById("caseSensitive").checked,
        isRegex: document.getElementById("isRegex").checked,
        dryRun: document.getElementById("dryRun").checked,
        runInConsole: document.getElementById("runInConsole").checked,
      };
    }

    document.getElementById("searchBtn").addEventListener("click", () => {
      vscodeApi.postMessage(collectPayload("search"));
    });

    document.getElementById("replaceBtn").addEventListener("click", () => {
      vscodeApi.postMessage(collectPayload("replace"));
    });

    document.getElementById("query").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        vscodeApi.postMessage(collectPayload("search"));
      }
    });

    window.addEventListener("message", (event) => {
      if (event.data?.type === "commandPreview") {
        previewEl.textContent = event.data.command || "";
      }
    });
  <\/script>
</body>
</html>`;
      }
    };
    function registerAlpineSearchView2(context) {
      const provider = new AlpineSearchViewProvider();
      context.subscriptions.push(
        vscode2.window.registerWebviewViewProvider("v86.searchReplaceView", provider)
      );
    }
    module2.exports = { registerAlpineSearchView: registerAlpineSearchView2 };
  }
});

// src/extension.js
var vscode = require("vscode");
var { bridge, attachBridgeRouter } = require_bridgeClient();
var {
  HostCommandBus,
  registerDefaultHostCommands,
  setHostCommandBus,
  processChunk
} = require_hostCommand();
var { AlpineFileSystemProvider } = require_alpineFs();
var { registerTerminalCommands } = require_alpinePty();
var { registerWorkspaceCommands } = require_workspaceInit();
var { registerStatusBarCommands } = require_statusBarCommands();
var { registerAlpineScm } = require_alpineScm();
var { registerAlpineRun } = require_alpineRun();
var { registerAlpineSearchView } = require_alpineSearchView();
function activate(context) {
  const hostCommands = new HostCommandBus();
  setHostCommandBus(hostCommands);
  attachBridgeRouter(processChunk);
  context.subscriptions.push(...registerDefaultHostCommands(hostCommands));
  let bootProgress = null;
  let resolveBoot = null;
  let bootFinished = false;
  function startBootNotification() {
    if (bootProgress || bootFinished) return;
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Alpine Linux VM",
        cancellable: false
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
          cancellable: false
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
  startBootNotification();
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
      vscode.window.showErrorMessage(`Alpine VM Error: ${msg.error || "Unknown boot error"}`, "Reload").then((choice) => {
        if (choice === "Reload") {
          vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      });
    } else if (msg.type === "llm-initializing") {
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
    }),
    // refresh event when any alpine file is changed or saved
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.scheme === "alpine" && event.contentChanges.length > 0) {
        bridge.dispatchEvent(new Event("v86:refresh"));
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "alpine") {
        bridge.dispatchEvent(new Event("v86:refresh"));
      }
    })
  );
  registerTerminalCommands(context);
  registerWorkspaceCommands(context, fsProvider);
  registerStatusBarCommands(context);
  const scm = registerAlpineScm(context);
  registerAlpineRun(context);
  registerAlpineSearchView(context);
  context.subscriptions.push(
    vscode.commands.registerCommand("workbench.action.chat.triggerSetup", () => {
      vscode.window.showInformationMessage("AI is not available in this lab environment.");
    })
  );
  let refreshTimer = null;
  const onRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
      } catch {
      }
      await scm.refresh();
    }, 1e3);
  };
  bridge.addEventListener("v86:refresh", onRefresh);
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(refreshTimer);
      bridge.removeEventListener("v86:refresh", onRefresh);
    }
  });
}
function deactivate() {
}
module.exports = { activate, deactivate };
