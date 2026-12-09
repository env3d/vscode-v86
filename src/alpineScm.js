const vscode = require("vscode");
const { vmRpc, shQuote } = require("./bridgeClient");

function getAlpineRepoUri() {
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
  return folder ? folder.uri : vscode.Uri.parse("alpine:/root");
}

function toRelPath(repoRootPath, uri) {
  const root = repoRootPath.replace(/\/+$/, "") || "/";
  const p = uri.path || "/";
  if (root === "/") return p.replace(/^\/+/, "");
  return p.startsWith(root + "/") ? p.slice(root.length + 1) : p.replace(/^\/+/, "");
}

async function runInSerial0(cmd, { submit = true } = {}) {
  const existing = vscode.window.terminals.find((t) => t.name === "Alpine Linux");
  if (existing) {
    existing.show();
  } else {
    await vscode.commands.executeCommand("v86.openTerminal");
  }

  await vmRpc("sendSerial0", {
    data: submit ? `${cmd}\r` : cmd,
    focus: true,
  });
}

function registerAlpineScm(context) {
  const rootUri = getAlpineRepoUri();
  const sc = vscode.scm.createSourceControl("alpine-git", "Alpine Git", rootUri);
  sc.inputBox.placeholder = "Commit message for Alpine repo";

  const stagedGroup = sc.createResourceGroup("staged", "Staged Changes");
  const changesGroup = sc.createResourceGroup("workingTree", "Changes");

  // Reads git status over ttyS1 so the SCM tree stays in sync without polluting ttyS0
  async function refresh() {
    const activeRoot = getAlpineRepoUri();
    const cwd = activeRoot.path || "/root";

    try {
      const { output } = await vmRpc("exec", {
        cmd: `cd ${shQuote(cwd)} && git status --porcelain=v1 2>/dev/null || true`,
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
        const fileUri = vscode.Uri.parse(`alpine:${base}/${relPath}`);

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
    vscode.commands.registerCommand("v86.scm.refresh", () => refresh()),
    vscode.commands.registerCommand("v86.scm.stage", async (resourceState) => {
      if (!resourceState?.resourceUri) return;
      const cwd = getAlpineRepoUri().path || "/root";
      const rel = toRelPath(cwd, resourceState.resourceUri);
      await runInSerial0(`cd ${shQuote(cwd)} && git add -- ${shQuote(rel)}`);
      setTimeout(() => refresh(), 600);
    }),
    vscode.commands.registerCommand("v86.scm.unstage", async (resourceState) => {
      if (!resourceState?.resourceUri) return;
      const cwd = getAlpineRepoUri().path || "/root";
      const rel = toRelPath(cwd, resourceState.resourceUri);
      await runInSerial0(`cd ${shQuote(cwd)} && git reset HEAD -- ${shQuote(rel)}`);
      setTimeout(() => refresh(), 600);
    }),
    vscode.commands.registerCommand("v86.scm.commit", async () => {
      const msg = (sc.inputBox.value || "").trim();
      if (!msg) {
        vscode.window.showWarningMessage("Enter a commit message first.");
        return;
      }
      const cwd = getAlpineRepoUri().path || "/root";
      await runInSerial0(`cd ${shQuote(cwd)} && git commit -m ${shQuote(msg)}`);
      sc.inputBox.value = "";
      setTimeout(() => refresh(), 800);
    }),
    vscode.commands.registerCommand("v86.scm.push", async () => {
      const cwd = getAlpineRepoUri().path || "/root";
      await runInSerial0(`cd ${shQuote(cwd)} && git push`);
      setTimeout(() => refresh(), 1500);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => refresh())
  );

  refresh();
}

module.exports = { registerAlpineScm };