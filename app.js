import { PDFDocument, degrees } from "./vendor/pdf-lib.esm.min.js";
import * as pdfjsLib from "./vendor/pdf.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdf.worker.mjs";

const MAX_FILES = 50;
const MAX_TOTAL_BYTES = 150 * 1024 * 1024;
const IDLE_LIMIT_MS = 30 * 60 * 1000;
const IDLE_WARNING_MS = 2 * 60 * 1000;

const state = {
  files: [],
  pages: [],
  selectedPageId: null,
  dragPageId: null,
  dropTargetPageId: null,
  movedPageId: null,
  activeDownloads: new Set(),
  idleDeadline: Date.now() + IDLE_LIMIT_MS,
};

const dom = {
  dropzone: document.querySelector("#dropzone"),
  fileInput: document.querySelector("#file-input"),
  fileCountLabel: document.querySelector("#file-count-label"),
  totalSizeLabel: document.querySelector("#total-size-label"),
  pageCountLabel: document.querySelector("#page-count-label"),
  statusMessage: document.querySelector("#status-message"),
  clearAllBtn: document.querySelector("#clear-all-btn"),
  downloadMergedBtn: document.querySelector("#download-merged-btn"),
  splitZipBtn: document.querySelector("#split-zip-btn"),
  previewCurrentBtn: document.querySelector("#preview-current-btn"),
  pagesList: document.querySelector("#pages-list"),
  emptyPagesState: document.querySelector("#empty-pages-state"),
  previewCanvas: document.querySelector("#preview-canvas"),
  previewPlaceholder: document.querySelector("#preview-placeholder"),
  previewLabel: document.querySelector("#preview-label"),
  idleCountdown: document.querySelector("#idle-countdown"),
  idleWarning: document.querySelector("#idle-warning"),
};

const PDF_LOAD_OPTIONS = {
  throwOnInvalidObject: false,
  updateMetadata: false,
};

registerServiceWorker();
bindEvents();
updateInterface();
window.setInterval(updateIdleCountdown, 1000);

function bindEvents() {
  dom.fileInput.addEventListener("change", async (event) => {
    await handleFileSelection(event.target.files);
    event.target.value = "";
  });

  dom.dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    markActivity(false);
    dom.dropzone.classList.add("drag-over");
  });

  dom.dropzone.addEventListener("dragleave", () => {
    dom.dropzone.classList.remove("drag-over");
  });

  dom.dropzone.addEventListener("drop", async (event) => {
    event.preventDefault();
    dom.dropzone.classList.remove("drag-over");
    await handleFileSelection(event.dataTransfer.files);
  });

  dom.clearAllBtn.addEventListener("click", () => {
    clearWorkspace("Workspace cleared.");
  });

  dom.downloadMergedBtn.addEventListener("click", async () => {
    await withBusyState("Building merged PDF...", async () => {
      const bytes = await buildMergedPdf();
      downloadBlob(bytes, "application/pdf", buildMergedFilename());
      setStatus("Merged PDF is ready and was downloaded.");
    });
  });

  dom.splitZipBtn.addEventListener("click", async () => {
    await withBusyState("Splitting pages to ZIP...", async () => {
      const zipBytes = await buildSplitZip();
      downloadBlob(zipBytes, "application/zip", buildSplitFilename());
      setStatus("ZIP with split pages is ready and was downloaded.");
    });
  });

  dom.previewCurrentBtn.addEventListener("click", async () => {
    await withBusyState("Preparing browser preview...", async () => {
      const bytes = await buildMergedPdf();
      const url = createDownloadUrl(new Blob([bytes], { type: "application/pdf" }));
      window.open(url, "_blank", "noopener,noreferrer");
      setStatus("Preview opened in a new tab.");
    });
  });

  const activityEvents = ["pointerdown", "keydown", "mousemove", "scroll", "touchstart"];
  for (const eventName of activityEvents) {
    window.addEventListener(eventName, () => markActivity(false), { passive: true });
  }

  window.addEventListener("pagehide", () => {
    revokeDownloadUrls();
  });
}

async function handleFileSelection(fileList) {
  markActivity(false);
  const files = Array.from(fileList ?? []);
  if (!files.length) {
    return;
  }

  if (state.files.length + files.length > MAX_FILES) {
    setStatus(`Limit exceeded. You can keep at most ${MAX_FILES} PDF files in one session.`, true);
    return;
  }

  const incomingBytes = files.reduce((total, file) => total + file.size, 0);
  if (getTotalBytes() + incomingBytes > MAX_TOTAL_BYTES) {
    setStatus("Total file size exceeds the 150 MB limit.", true);
    return;
  }

  const invalidFile = files.find((file) => !isPdfFile(file));
  if (invalidFile) {
    setStatus(`Only PDF files are allowed. Rejected: ${invalidFile.name}`, true);
    return;
  }

  try {
    setStatus("Loading PDF files...");

    for (const file of files) {
      const originalBytes = new Uint8Array(await file.arrayBuffer());
      const previewBytes = originalBytes.slice();
      const exportBytes = originalBytes.slice();
      const storedBytes = originalBytes.slice();
      const sourceDoc = await pdfjsLib.getDocument({ data: previewBytes }).promise;
      const exportReady = await canManipulatePdf(exportBytes);
      const source = {
        id: crypto.randomUUID(),
        name: sanitizeFileBase(file.name),
        originalName: file.name,
        size: file.size,
        bytes: storedBytes,
        pageCount: sourceDoc.numPages,
        pdfjsDoc: sourceDoc,
        exportReady,
      };

      state.files.push(source);

      for (let pageIndex = 0; pageIndex < source.pageCount; pageIndex += 1) {
        state.pages.push({
          id: crypto.randomUUID(),
          sourceId: source.id,
          sourcePageIndex: pageIndex,
          rotation: 0,
        });
      }
    }

    if (!state.selectedPageId && state.pages[0]) {
      state.selectedPageId = state.pages[0].id;
    }

    if (state.files.some((file) => !file.exportReady)) {
      setStatus("Some files can be previewed but not exported. They appear to be encrypted or access-restricted.", true);
    } else {
      setStatus(`Loaded ${files.length} PDF file(s) locally.`);
    }
    updateInterface();
    await renderPagesList();
    await renderSelectedPagePreview();
  } catch (error) {
    console.error(error);
    setStatus("A PDF could not be loaded. It may be damaged, password-protected or invalid.", true);
  }
}

function updateInterface() {
  const totalBytes = getTotalBytes();
  dom.fileCountLabel.textContent = `${state.files.length} / ${MAX_FILES} files`;
  dom.totalSizeLabel.textContent = `${formatMb(totalBytes)} MB / 150 MB`;
  dom.pageCountLabel.textContent = `${state.pages.length} pages loaded`;
  dom.emptyPagesState.hidden = state.pages.length > 0;
  dom.pagesList.hidden = state.pages.length === 0;

  const hasPages = state.pages.length > 0;
  dom.downloadMergedBtn.disabled = !hasPages;
  dom.splitZipBtn.disabled = !hasPages;
  dom.previewCurrentBtn.disabled = !hasPages;
  dom.clearAllBtn.disabled = !hasPages && state.files.length === 0;

  if (!hasPages) {
    dom.previewCanvas.hidden = true;
    dom.previewPlaceholder.hidden = false;
    dom.previewLabel.textContent = "Select a page to preview it here.";
  }
}

async function renderPagesList() {
  dom.pagesList.replaceChildren();
  dom.pagesList.classList.toggle("is-drag-active", Boolean(state.dragPageId));

  for (let index = 0; index < state.pages.length; index += 1) {
    const pageRef = state.pages[index];
    const source = getSourceById(pageRef.sourceId);
    const card = document.createElement("article");
    card.className = "page-card";
    card.draggable = true;
    card.dataset.pageId = pageRef.id;

    if (pageRef.id === state.selectedPageId) {
      card.classList.add("is-selected");
    }
    if (pageRef.id === state.dropTargetPageId) {
      card.classList.add("drop-target");
    }
    if (pageRef.id === state.movedPageId) {
      card.classList.add("just-moved");
    }

    const canvas = document.createElement("canvas");
    const meta = document.createElement("div");
    meta.className = "page-meta";

    const title = document.createElement("p");
    title.className = "page-title";
    title.textContent = `Page ${index + 1}`;

    const subtitle = document.createElement("p");
    subtitle.className = "page-subtitle";
    subtitle.textContent = `${source.name} - source page ${pageRef.sourcePageIndex + 1} - rotate ${pageRef.rotation} deg${source.exportReady ? "" : " - locked for export"}`;

    const actions = document.createElement("div");
    actions.className = "page-actions";

    const rotateBtn = document.createElement("button");
    rotateBtn.type = "button";
    rotateBtn.className = "secondary-btn";
    rotateBtn.textContent = "Rotate";
    rotateBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      rotatePage(pageRef.id);
      await renderPagesList();
      await renderSelectedPagePreview();
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "secondary-btn";
    deleteBtn.textContent = "Delete";
    deleteBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      deletePage(pageRef.id);
      updateInterface();
      await renderPagesList();
      await renderSelectedPagePreview();
    });

    actions.append(rotateBtn, deleteBtn);
    meta.append(title, subtitle, actions);
    card.append(canvas, meta);

    card.addEventListener("click", async () => {
      state.selectedPageId = pageRef.id;
      await renderPagesList();
      await renderSelectedPagePreview();
    });

    card.addEventListener("dragstart", () => {
      state.dragPageId = pageRef.id;
      state.dropTargetPageId = null;
      card.classList.add("is-dragging");
      markActivity(false);
      dom.pagesList.classList.add("is-drag-active");
    });

    card.addEventListener("dragend", () => {
      state.dragPageId = null;
      state.dropTargetPageId = null;
      card.classList.remove("is-dragging");
      dom.pagesList.classList.remove("is-drag-active");
      void renderPagesList();
    });

    card.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (state.dragPageId && state.dragPageId !== pageRef.id && state.dropTargetPageId !== pageRef.id) {
        state.dropTargetPageId = pageRef.id;
        void renderPagesList();
      }
    });

    card.addEventListener("dragleave", () => {
      if (state.dropTargetPageId === pageRef.id) {
        state.dropTargetPageId = null;
        void renderPagesList();
      }
    });

    card.addEventListener("drop", async (event) => {
      event.preventDefault();
      const draggedId = state.dragPageId;
      if (!draggedId || draggedId === pageRef.id) {
        return;
      }

      movePageBefore(draggedId, pageRef.id);
      state.dropTargetPageId = null;
      state.movedPageId = draggedId;
      await renderPagesList();
      await renderSelectedPagePreview();
      setStatus("Page order updated.");
      window.setTimeout(() => {
        if (state.movedPageId === draggedId) {
          state.movedPageId = null;
          void renderPagesList();
        }
      }, 700);
    });

    dom.pagesList.append(card);
    await renderPageCanvas(pageRef, canvas, 0.24);
  }
}

async function renderSelectedPagePreview() {
  const selected = getSelectedPage();
  if (!selected) {
    dom.previewCanvas.hidden = true;
    dom.previewPlaceholder.hidden = false;
    dom.previewLabel.textContent = "Select a page to preview it here.";
    return;
  }

  await renderPageCanvas(selected, dom.previewCanvas, 1.2);
  const source = getSourceById(selected.sourceId);
  dom.previewCanvas.hidden = false;
  dom.previewPlaceholder.hidden = true;
  dom.previewLabel.textContent = `${source.originalName} • source page ${selected.sourcePageIndex + 1} • rotation ${selected.rotation}°`;
}

async function renderPageCanvas(pageRef, canvas, scale) {
  const source = getSourceById(pageRef.sourceId);
  const page = await source.pdfjsDoc.getPage(pageRef.sourcePageIndex + 1);
  const viewport = page.getViewport({ scale, rotation: pageRef.rotation });
  const context = canvas.getContext("2d", { alpha: false });

  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);

  await page.render({
    canvasContext: context,
    viewport,
  }).promise;
}

function rotatePage(pageId) {
  markActivity(true);
  const page = state.pages.find((item) => item.id === pageId);
  if (!page) {
    return;
  }

  page.rotation = (page.rotation + 90) % 360;
  setStatus(`Rotated page ${getPageIndex(pageId) + 1}.`);
}

function deletePage(pageId) {
  markActivity(true);
  const pageIndex = state.pages.findIndex((item) => item.id === pageId);
  if (pageIndex < 0) {
    return;
  }

  state.pages.splice(pageIndex, 1);
  if (state.selectedPageId === pageId) {
    state.selectedPageId = state.pages[Math.min(pageIndex, state.pages.length - 1)]?.id ?? null;
  }
  setStatus("Page removed from the output document.");
}

function movePageBefore(draggedId, targetId) {
  markActivity(true);
  const draggedIndex = state.pages.findIndex((item) => item.id === draggedId);
  const targetIndex = state.pages.findIndex((item) => item.id === targetId);

  if (draggedIndex < 0 || targetIndex < 0) {
    return;
  }

  const [draggedPage] = state.pages.splice(draggedIndex, 1);
  const insertIndex = draggedIndex < targetIndex ? targetIndex - 1 : targetIndex;
  state.pages.splice(insertIndex, 0, draggedPage);
}

async function buildMergedPdf() {
  const merged = await PDFDocument.create();
  const sourceDocs = new Map();

  for (const pageRef of state.pages) {
    let sourceDoc = sourceDocs.get(pageRef.sourceId);
    if (!sourceDoc) {
      const sourceFile = getSourceById(pageRef.sourceId);
      if (!sourceFile.exportReady) {
        throw new Error(`Export is blocked for ${sourceFile.originalName}`);
      }
      sourceDoc = await PDFDocument.load(sourceFile.bytes, PDF_LOAD_OPTIONS);
      sourceDocs.set(pageRef.sourceId, sourceDoc);
    }

    const [copiedPage] = await merged.copyPages(sourceDoc, [pageRef.sourcePageIndex]);
    copiedPage.setRotation(degrees(pageRef.rotation));
    merged.addPage(copiedPage);
  }

  return merged.save();
}

async function buildSplitZip() {
  const zip = new window.JSZip();
  const sourceDocs = new Map();

  for (let index = 0; index < state.pages.length; index += 1) {
    const pageRef = state.pages[index];
    let sourceDoc = sourceDocs.get(pageRef.sourceId);
    if (!sourceDoc) {
      const sourceFile = getSourceById(pageRef.sourceId);
      if (!sourceFile.exportReady) {
        throw new Error(`Export is blocked for ${sourceFile.originalName}`);
      }
      sourceDoc = await PDFDocument.load(sourceFile.bytes, PDF_LOAD_OPTIONS);
      sourceDocs.set(pageRef.sourceId, sourceDoc);
    }

    const singlePagePdf = await PDFDocument.create();
    const [copiedPage] = await singlePagePdf.copyPages(sourceDoc, [pageRef.sourcePageIndex]);
    copiedPage.setRotation(degrees(pageRef.rotation));
    singlePagePdf.addPage(copiedPage);

    const source = getSourceById(pageRef.sourceId);
    const fileName = `${String(index + 1).padStart(3, "0")}-${source.name}-page-${pageRef.sourcePageIndex + 1}.pdf`;
    zip.file(fileName, await singlePagePdf.save());
  }

  return zip.generateAsync({ type: "uint8array" });
}

function clearWorkspace(statusText = "Workspace cleared due to inactivity.") {
  revokeDownloadUrls();
  for (const source of state.files) {
    source.pdfjsDoc.destroy();
  }
  state.files.splice(0, state.files.length);
  state.pages.splice(0, state.pages.length);
  state.selectedPageId = null;
  state.dragPageId = null;
  state.dropTargetPageId = null;
  state.movedPageId = null;
  dom.pagesList.replaceChildren();
  dom.previewCanvas.getContext("2d")?.clearRect(0, 0, dom.previewCanvas.width, dom.previewCanvas.height);
  updateInterface();
  setStatus(statusText);
  resetIdleTimer();
}

function downloadBlob(bytes, mimeType, fileName) {
  const blob = new Blob([bytes], { type: mimeType });
  const url = createDownloadUrl(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.click();
}

function createDownloadUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.activeDownloads.add(url);
  return url;
}

function revokeDownloadUrls() {
  for (const url of state.activeDownloads) {
    URL.revokeObjectURL(url);
  }
  state.activeDownloads.clear();
}

function setStatus(message, isError = false) {
  dom.statusMessage.textContent = message;
  dom.statusMessage.style.color = isError ? "var(--warning)" : "var(--success)";
}

function isPdfFile(file) {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

function getTotalBytes() {
  return state.files.reduce((sum, file) => sum + file.size, 0);
}

function formatMb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function getSourceById(sourceId) {
  return state.files.find((file) => file.id === sourceId);
}

function getSelectedPage() {
  return state.pages.find((page) => page.id === state.selectedPageId) ?? null;
}

function getPageIndex(pageId) {
  return state.pages.findIndex((page) => page.id === pageId);
}

function sanitizeFileBase(fileName) {
  return fileName.replace(/\.pdf$/i, "").replace(/[^a-z0-9-_]+/gi, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "document";
}

function buildMergedFilename() {
  return `merged-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.pdf`;
}

function buildSplitFilename() {
  return `split-pages-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
}

async function withBusyState(statusText, action) {
  markActivity(false);
  dom.downloadMergedBtn.disabled = true;
  dom.splitZipBtn.disabled = true;
  dom.previewCurrentBtn.disabled = true;
  setStatus(statusText);

  try {
    await action();
  } catch (error) {
    console.error(error);
    const message = String(error?.message || "");
    if (message.toLowerCase().includes("blocked")) {
      setStatus("Export is blocked for at least one loaded PDF. The file is likely encrypted or has editing restrictions.", true);
      return;
    }
    setStatus("The PDF operation failed. I added a more tolerant parser, but this file still could not be rebuilt locally.", true);
  } finally {
    updateInterface();
  }
}

async function canManipulatePdf(bytes) {
  try {
    await PDFDocument.load(bytes, PDF_LOAD_OPTIONS);
    return true;
  } catch (error) {
    const message = String(error?.message || "").toLowerCase();
    if (message.includes("encrypted") || message.includes("password") || message.includes("protect")) {
      return false;
    }
    throw error;
  }
}

function markActivity(showResetMessage) {
  const msLeft = state.idleDeadline - Date.now();
  if (showResetMessage && msLeft <= IDLE_WARNING_MS) {
    setStatus("Activity detected. Auto-clear timer was reset.");
  }
  resetIdleTimer();
}

function resetIdleTimer() {
  state.idleDeadline = Date.now() + IDLE_LIMIT_MS;
  updateIdleCountdown();
}

function updateIdleCountdown() {
  const remaining = Math.max(0, state.idleDeadline - Date.now());
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);
  dom.idleCountdown.textContent = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

  if (remaining === 0) {
    clearWorkspace();
    return;
  }

  if (remaining <= IDLE_WARNING_MS) {
    dom.idleWarning.textContent = "No activity detected. Workspace will be cleared soon unless you interact.";
    dom.idleWarning.style.color = "var(--warning)";
  } else {
    dom.idleWarning.textContent = "Any click, key press or file action resets the timer.";
    dom.idleWarning.style.color = "var(--muted)";
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) {
    return;
  }

  window.addEventListener("load", async () => {
    try {
      await navigator.serviceWorker.register("./sw.js");
    } catch (error) {
      console.error("Service worker registration failed", error);
    }
  });
}
