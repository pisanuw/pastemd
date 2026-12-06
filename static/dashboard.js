/* dashboard.js — authenticated user dashboard */

// Page-level guard: any script error or unhandled promise rejection prints in
// #post-alert, so a failure shows on a phone with no developer tools.
function showPageError(prefix, detail) {
  const el = document.getElementById("post-alert");
  if (!el) return;
  el.textContent = `${prefix}: ${detail}`;
  el.className = "alert alert-error";
}
window.addEventListener("error", (e) => {
  // Script errors only; a failed image or script load has no message.
  if (!e.message) return;
  const where = e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno})` : "";
  showPageError("Something went wrong on this page", `${e.message}${where}`);
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason;
  showPageError("Something went wrong on this page", (r && (r.message || String(r))) || "unknown error");
});

let currentUser = null;

function formatDate(iso) {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function showPostAlert(msg, isError = true) {
  const el = document.getElementById("post-alert");
  el.textContent = msg;
  el.className = `alert ${isError ? "alert-error" : "alert-success"}`;
  el.classList.remove("hidden");
}

function renderPostList(posts) {
  const list = document.getElementById("post-list");
  const empty = document.getElementById("posts-empty");
  document.getElementById("posts-loading").classList.add("hidden");

  if (!posts.length) {
    empty.classList.remove("hidden");
    return;
  }

  list.innerHTML = posts.map((p) => `
    <li class="post-item" data-id="${p.id}">
      <span class="post-item-title">
        <a href="/p/${p.id}" target="_blank" rel="noopener noreferrer">${escHtml(p.title)}</a>
      </span>
      <span class="post-item-meta">${formatDate(p.createdAt)}</span>
      <span class="post-item-actions">
        <button class="btn btn-danger delete-btn" data-id="${p.id}" data-title="${escHtml(p.title)}">Delete</button>
      </span>
    </li>
  `).join("");

  list.querySelectorAll(".delete-btn").forEach((btn) => {
    btn.addEventListener("click", () => deletePost(btn.dataset.id, btn.dataset.title));
  });
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function loadPosts() {
  try {
    const res = await fetch("/api/posts");
    if (res.status === 401) { location.replace("/"); return; }
    const { posts } = await res.json();
    renderPostList(posts);
  } catch {
    document.getElementById("posts-loading").innerHTML =
      '<p class="text-danger">Failed to load posts.</p>';
  }
}

async function deletePost(id, title) {
  if (!confirm(`Delete "${title}"? This cannot be undone.`)) return;
  try {
    const res = await fetch(`/api/posts/${id}`, { method: "DELETE" });
    if (res.ok) {
      document.querySelector(`.post-item[data-id="${id}"]`)?.remove();
      const list = document.getElementById("post-list");
      if (!list.children.length) {
        document.getElementById("posts-empty").classList.remove("hidden");
      }
    } else {
      const d = await res.json();
      alert(d.error || "Failed to delete post.");
    }
  } catch {
    alert("Network error. Please try again.");
  }
}

// Init: check auth
fetch("/api/auth/me")
  .then(async (res) => {
    if (!res.ok) { location.replace("/"); return; }
    currentUser = await res.json();
    document.getElementById("user-email").textContent = currentUser.email;
    if (currentUser.is_admin) {
      const adminLink = document.createElement("a");
      adminLink.href = "/admin.html";
      adminLink.className = "btn btn-secondary btn-sm";
      adminLink.textContent = "Admin";
      document.getElementById("logout-btn").insertAdjacentElement("beforebegin", adminLink);
    }
    loadPosts();
  })
  .catch(() => location.replace("/"));

// Logout
document.getElementById("logout-btn").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.replace("/");
});

// Generate API token
document.getElementById("api-token-btn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/api-token", { method: "POST" });
    if (!res.ok) {
      alert("Failed to generate API token.");
      return;
    }
    const { token } = await res.json();
    const box = document.getElementById("api-token-box");
    const ta = document.getElementById("api-token-value");
    ta.value = token;
    box.classList.remove("hidden");
    ta.focus();
    ta.select();
  } catch {
    alert("Network error. Please try again.");
  } finally {
    btn.disabled = false;
  }
});

// File upload → populate textarea (.md and .docx supported).
// The label's for= opens the picker; there is no click handler on it. A second
// activation in the same tap (the old fileInput.click()) makes WebKit, which is
// Safari and every browser on iOS, replace the open picker's chooser while the
// picker still answers to the old one, so the picked file was dropped and no
// change event fired. Every outcome below prints in #file-status.
const MAX_TEXT_BYTES = 1_000_000; // the post limit, MAX_CONTENT_BYTES in netlify/functions/posts.mjs
const MAX_DOCX_BYTES = 10 * 1024 * 1024; // MAX_FILE_BYTES in netlify/functions/convert.mjs
const TEXT_NAME = /\.(md|markdown|txt)$/i;
const DOCX_NAME = /\.docx$/i;
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const fileInput = document.getElementById("post-file");
const fileStatus = document.getElementById("file-status");
const contentEl = document.getElementById("post-content");

function setFileStatus(msg, isError = false) {
  fileStatus.textContent = msg;
  fileStatus.classList.toggle("is-error", isError);
}

// Decimal units, as the post limit is stated: 1 MB is 1,000,000 bytes.
function formatBytes(n) {
  const short = (x) => String(Number(x.toFixed(1)));
  if (n < 1000) return `${n} bytes`;
  if (n < 1_000_000) return `${short(n / 1000)} KB`;
  return `${short(n / 1_000_000)} MB`;
}

// "Yasam_Krizleri_-_Bir_Sohbet.md" → "Yasam Krizleri Bir Sohbet": - and _ become spaces,
// runs of spaces become one.
function titleFromFileName(name) {
  return name
    .replace(/\.(md|markdown|txt|docx)$/i, "")
    .replace(/[-_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fillTitleFrom(name) {
  const titleEl = document.getElementById("post-title");
  if (!titleEl.value) titleEl.value = titleFromFileName(name);
}

function fileKind(file) {
  if (DOCX_NAME.test(file.name) || file.type === DOCX_TYPE) return "docx";
  if (TEXT_NAME.test(file.name) || file.type === "text/markdown" || file.type === "text/plain") return "md";
  return null;
}

async function importDocx(file) {
  document.getElementById("file-converting").classList.remove("hidden");
  try {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch("/api/convert/docx", { method: "POST", body: formData });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      const msg = d.error || `Failed to convert Word document (HTTP ${res.status}).`;
      showPostAlert(msg);
      setFileStatus(`${file.name}: ${msg}`, true);
      return;
    }
    const { markdown, title, imagesStripped } = await res.json();
    contentEl.value = markdown;
    const titleEl = document.getElementById("post-title");
    if (!titleEl.value) titleEl.value = title || titleFromFileName(file.name);
    if (imagesStripped) {
      document.getElementById("images-stripped-notice").classList.remove("hidden");
    }
    setFileStatus(`Loaded ${markdown.length.toLocaleString()} characters from ${file.name}`);
    window.hintwise?.track("file_imported", { kind: "docx" });
  } catch (err) {
    const msg = `Network error converting Word document (${err?.message || err}). Please try again.`;
    showPostAlert(msg);
    setFileStatus(`${file.name}: ${msg}`, true);
  } finally {
    document.getElementById("file-converting").classList.add("hidden");
  }
}

function readTextFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const text = typeof reader.result === "string" ? reader.result : "";
    contentEl.value = text;
    fillTitleFrom(file.name);
    setFileStatus(`Loaded ${text.length.toLocaleString()} characters from ${file.name}`);
    window.hintwise?.track("file_imported", { kind: "md" });
  };
  const failed = (what) => () => {
    const err = reader.error;
    const detail = err ? `${err.name}: ${err.message}` : "no error details";
    setFileStatus(`Could not read ${file.name} (${what}): ${detail}`, true);
  };
  reader.onerror = failed("read error");
  reader.onabort = failed("read aborted");
  try {
    reader.readAsText(file);
  } catch (err) {
    setFileStatus(`Could not read ${file.name}: ${err?.name || "Error"}: ${err?.message || err}`, true);
  }
}

// One path for a picked file and a dropped one.
function importFile(file) {
  document.getElementById("images-stripped-notice").classList.add("hidden");
  if (!file) {
    setFileStatus("No file was picked.", true);
    return;
  }
  setFileStatus(`${file.name} (${formatBytes(file.size)})`);
  const kind = fileKind(file);
  if (!kind) {
    setFileStatus(
      `${file.name} is not a supported file type${file.type ? ` (${file.type})` : ""}. Pick a .md or .docx file.`,
      true,
    );
    return;
  }
  if (file.size === 0) {
    setFileStatus(`${file.name} is empty (0 bytes). Nothing to load.`, true);
    return;
  }
  const max = kind === "docx" ? MAX_DOCX_BYTES : MAX_TEXT_BYTES;
  if (file.size > max) {
    setFileStatus(
      `${file.name} is too large: ${file.size.toLocaleString()} bytes; the limit is ${max.toLocaleString()} bytes (${formatBytes(max)}).`,
      true,
    );
    return;
  }
  if (kind === "docx") importDocx(file);
  else readTextFile(file);
}

fileInput.addEventListener("change", () => {
  const file = fileInput.files && fileInput.files[0];
  // Clear the value so picking the same file again fires change again.
  fileInput.value = "";
  importFile(file);
});
// Fired where supported when the picker closes without a file.
fileInput.addEventListener("cancel", () => {
  setFileStatus("The file picker was closed without a file.", true);
});

// A file dropped onto the text box goes through the same path.
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
contentEl.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  contentEl.classList.add("textarea-drop");
});
contentEl.addEventListener("dragleave", () => contentEl.classList.remove("textarea-drop"));
contentEl.addEventListener("drop", (e) => {
  contentEl.classList.remove("textarea-drop");
  if (!hasFiles(e)) return; // dropped text: the browser inserts it as usual
  e.preventDefault();
  importFile(e.dataTransfer.files[0]);
});

// Preview button — renders markdown server-side and opens result in a new tab
document.getElementById("preview-btn").addEventListener("click", async () => {
  const title = document.getElementById("post-title").value.trim();
  const content = document.getElementById("post-content").value;

  if (!content.trim()) {
    showPostAlert("Add some content before previewing.");
    return;
  }

  // Open tab immediately (user gesture) to avoid popup blockers, then write content
  const win = window.open("", "_blank");
  if (!win) {
    showPostAlert("Please allow pop-ups for this site to use preview.");
    return;
  }

  try {
    const res = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content }),
    });
    if (res.ok) {
      const html = await res.text();
      win.document.write(html);
      win.document.close();
      window.hintwise?.track("preview_opened");
    } else {
      win.close();
      showPostAlert("Preview failed. Please try again.");
    }
  } catch {
    win.close();
    showPostAlert("Network error. Please try again.");
  }
});

// Post form submission
document.getElementById("post-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("post-btn");
  const title = document.getElementById("post-title").value.trim();
  const content = document.getElementById("post-content").value;
  const password = document.getElementById("post-password").value;

  document.getElementById("post-alert").classList.add("hidden");
  document.getElementById("success-box").classList.add("hidden");

  btn.disabled = true;
  btn.textContent = "Publishing…";

  try {
    const res = await fetch("/api/posts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content, ...(password ? { password } : {}) }),
    });
    const data = await res.json();
    if (res.ok) {
      const url = `${location.origin}${data.url}`;
      const box = document.getElementById("success-box");
      const link = document.getElementById("post-url-link");
      link.href = url;
      link.textContent = url;
      box.classList.remove("hidden");
      // HintWise analytics: only whether the post has a password, never its content.
      window.hintwise?.track("post_created", { protected: Boolean(password) });

      // Reset form
      document.getElementById("post-form").reset();
      setFileStatus("");

      // Reload post list
      document.getElementById("posts-loading").classList.remove("hidden");
      document.getElementById("post-list").innerHTML = "";
      document.getElementById("posts-empty").classList.add("hidden");
      loadPosts();
    } else {
      showPostAlert(data.error || "Failed to publish.");
    }
  } catch {
    showPostAlert("Network error. Please try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Publish";
  }
});
