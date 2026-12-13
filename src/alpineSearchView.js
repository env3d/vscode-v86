const vscode = require("vscode");
const { runInSerial0, shQuote } = require("./bridgeClient");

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
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
  return folder?.uri?.path || "/root";
}

function buildSearchCommand({ targetDir, query, caseSensitive, isRegex, fileGlob }) {
  const dir = (targetDir || "/root").trim() || "/root";
  const nameFilter = (fileGlob || "").trim()
    ? ` -name ${shQuote(fileGlob.trim())}`
    : "";
  const grepFlags = [
    "-rnII",
    caseSensitive ? "" : "-i",
    isRegex ? "-E" : "-F",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    `find ${shQuote(dir)} ` +
    `-path '*/.git' -prune -o ` +
    `-path '*/node_modules' -prune -o ` +
    `-type f${nameFilter} -exec grep ${grepFlags} -e ${shQuote(query)} {} +`
  );
}

function buildReplaceCommand({
  targetDir,
  query,
  replacement,
  caseSensitive,
  isRegex,
  fileGlob,
  dryRun,
}) {
  const dir = (targetDir || "/root").trim() || "/root";
  const nameFilter = (fileGlob || "").trim()
    ? ` -name ${shQuote(fileGlob.trim())}`
    : "";
  const pat = escapeSedPattern(query, isRegex);
  const rep = escapeSedReplacement(replacement ?? "");
  const sedFlags = caseSensitive ? "g" : "gi";
  const sedExpr = `s/${pat}/${rep}/${sedFlags}`;

  if (dryRun) {
    // Preview matching lines and simulated sed output without modifying files
    const grepFlags = ["-rnII", caseSensitive ? "" : "-i", isRegex ? "-E" : "-F"]
      .filter(Boolean)
      .join(" ");
    return (
      `find ${shQuote(dir)} ` +
      `-path '*/.git' -prune -o ` +
      `-path '*/node_modules' -prune -o ` +
      `-type f${nameFilter} -exec grep -l ${grepFlags} -e ${shQuote(query)} {} + | ` +
      `xargs -r sed -n ${shQuote(sedExpr + "p")}`
    );
  }

  // BusyBox / Alpine compatible in-place sed via temp file so it works cleanly on Alpine
  const script =
    `for f in "$@"; do ` +
    `sed ${shQuote(sedExpr)} "$f" > "$f.v86tmp" && mv "$f.v86tmp" "$f"; ` +
    `done`;

  return (
    `find ${shQuote(dir)} ` +
    `-path '*/.git' -prune -o ` +
    `-path '*/node_modules' -prune -o ` +
    `-type f${nameFilter} -exec sh -c ${shQuote(script)} _ {} +`
  );
}

class AlpineSearchViewProvider {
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
          command: "# Enter a search pattern first",
        });
        return;
      }

      const cmd =
        msg.type === "replace"
          ? buildReplaceCommand(msg)
          : buildSearchCommand(msg);

      webviewView.webview.postMessage({
        type: "commandPreview",
        command: cmd,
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
  </script>
</body>
</html>`;
  }
}

function registerAlpineSearchView(context) {
  const provider = new AlpineSearchViewProvider();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("v86.searchReplaceView", provider)
  );
}

module.exports = { registerAlpineSearchView };