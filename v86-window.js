// vscode-v86/v86-window.js

const STYLE_ID = "v86-window-styles";

function injectStyles(id) {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    #${id} {
      position: fixed;
      bottom: 32px;
      right: 20px;
      width: 480px;
      height: 390px;
      display: flex;
      flex-direction: column;
      background: #111;
      border: 1px solid #444;
      border-radius: 6px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
      overflow: hidden;
      resize: both;
      z-index: 9999;
      visibility: hidden;
      pointer-events: none;
    }
    #${id}.open {
      visibility: visible;
      pointer-events: auto;
    }
    #${id}.fullscreen {
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      bottom: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      border-radius: 0;
      border: none;
      resize: none;
    }
    #${id} .v86-titlebar {
      height: 30px;
      flex-shrink: 0;
      background: #1e1e1e;
      color: #ccc;
      font: 12px/30px system-ui, -apple-system, sans-serif;
      padding: 0 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: move;
      user-select: none;
      border-bottom: 1px solid #333;
    }
    #${id} .v86-actions {
      display: flex;
      gap: 4px;
    }
    #${id} .v86-titlebar button {
      background: transparent;
      border: none;
      color: #ccc;
      cursor: pointer;
      padding: 2px 6px;
      font-size: 13px;
      line-height: 1;
      border-radius: 3px;
    }
    #${id} .v86-titlebar button:hover {
      color: #fff;
      background: #333;
    }
    #${id} iframe {
      flex: 1;
      width: 100%;
      height: 100%;
      border: none;
    }
  `;
  document.head.appendChild(style);
}

export function create_window(windowId = "v86-window", options = {}) {
  const {
    title = "Alpine VGA Display",
    startOpen = false,
    width = 640,
    height = 480,
  } = options;

  const win = typeof windowId === "string" ? document.getElementById(windowId) : windowId;
  if (!win) {
    throw new Error(`v86-window: element #${windowId} not found`);
  }

  if (win._vgaController) {
    return win._vgaController;
  }

  injectStyles(win.id);

  // Set initial viewport dimensions (add 30px for .v86-titlebar)
  win.style.width = `${width}px`;
  win.style.height = `${height + 30}px`;

  const iframe = win.querySelector("iframe");
  if (startOpen) win.classList.add("open");

  const titlebar = document.createElement("div");
  titlebar.className = "v86-titlebar";
  titlebar.innerHTML = `
    <span>${title}</span>
    <div class="v86-actions">
      <button type="button" data-action="fullscreen" title="Toggle Fullscreen">⛶</button>
      <button type="button" data-action="close" title="Hide Display">✕</button>
    </div>
  `;
  win.prepend(titlebar);

  const open = () => win.classList.add("open");
  const close = () => {
    win.classList.remove("open");
    win.classList.remove("fullscreen");
  };
  const toggle = (force) => {
    const shouldOpen = force !== undefined ? Boolean(force) : !win.classList.contains("open");
    shouldOpen ? open() : close();
  };
  const toggleFullscreen = () => {
    if (!win.classList.contains("open")) open();
    win.classList.toggle("fullscreen");
  };

  titlebar.querySelector('[data-action="fullscreen"]').addEventListener("click", toggleFullscreen);
  titlebar.querySelector('[data-action="close"]').addEventListener("click", close);

  let dragOffset = null;

  titlebar.addEventListener("mousedown", (e) => {
    if (e.target.closest("button") || win.classList.contains("fullscreen")) return;
    const rect = win.getBoundingClientRect();
    win.style.left = `${rect.left}px`;
    win.style.top = `${rect.top}px`;
    win.style.right = "auto";
    win.style.bottom = "auto";
    dragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (iframe) iframe.style.pointerEvents = "none";
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragOffset) return;
    const maxX = Math.max(0, window.innerWidth - 80);
    const maxY = Math.max(0, window.innerHeight - 30);
    const x = Math.min(maxX, Math.max(0, e.clientX - dragOffset.x));
    const y = Math.min(maxY, Math.max(0, e.clientY - dragOffset.y));
    win.style.left = `${x}px`;
    win.style.top = `${y}px`;
  });

  window.addEventListener("mouseup", () => {
    if (!dragOffset) return;
    dragOffset = null;
    if (iframe) iframe.style.pointerEvents = "auto";
  });

  const controller = { element: win, iframe, open, close, toggle, toggleFullscreen };
  win._vgaController = controller;
  return controller;
}