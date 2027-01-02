"use strict";

const $ = id => document.getElementById(id);
const BUCKET = "shared-files";
const STORAGE_LIMIT = 5 * 1024 * 1024 * 1024;

const db = window.supabase.createClient(
  window.HOTSPOT_SUPABASE_URL,
  window.HOTSPOT_SUPABASE_KEY
);

let currentPath = "";
let currentFolderId = null;
let currentUser = null;
let profile = null;
let hostMode = false;
let allFiles = [];
let allFolders = [];
let storageUsed = 0;
let realtimeChannel = null;
let selectedItems = new Map();
let longPressTimer = null;
let suppressNextItemClick = false;

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 3000);
}

function sizeText(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3);
  return (bytes / 1024 ** i).toFixed(i ? 1 : 0) + " " + units[i];
}

function dateText(value) {
  return new Date(value).toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function remainingText(value) {
  const ms = new Date(value).getTime() - Date.now();
  if (ms <= 0) return "Expired";
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(hours / 24);
  return days
    ? `${days}d ${hours % 24}h remaining`
    : `${hours}h ${Math.floor((ms % 3600000) / 60000)}m remaining`;
}

function fileIcon(file) {
  if (file.type === "folder") return "📁";
  const ext = file.name.split(".").pop().toLowerCase();
  if (["jpg","jpeg","png","webp","gif"].includes(ext)) return "🖼️";
  if (["mp4","mkv","mov","avi"].includes(ext)) return "🎬";
  if (["mp3","wav","ogg"].includes(ext)) return "🎵";
  if (["zip","rar","7z","tar","gz"].includes(ext)) return "📦";
  if (ext === "pdf") return "📕";
  if (["txt","doc","docx"].includes(ext)) return "📄";
  return "📃";
}

function showPage(name) {
  if (!currentUser) return showAccount();

  document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
  document.querySelectorAll(".nav").forEach(b => b.classList.remove("active"));

  $(name)?.classList.add("active");
  document.querySelector(`[data-page="${name}"]`)?.classList.add("active");

  if (name === "files") loadFiles();
  if (name === "uploads") loadUploads();
  if (name === "home") loadRecent();
  if (name === "history") loadHistory();
}

function openModal(title, html) {
  $("modalTitle").textContent = title;
  $("modalBody").innerHTML = html;
  $("modal").classList.add("open");
}

function closeModal() {
  $("modal").classList.remove("open", "confirm-mode");
  document.querySelector(".modal-card")?.classList.remove("delete-dialog");
  $("modalBody").replaceChildren();
}

function showAccount() {
  if (currentUser) {
    openModal("Your account", `
      <p><b>${escapeHTML(profile?.display_name || currentUser.email)}</b></p>
      <p class="muted">${escapeHTML(currentUser.email)}</p>
      <p>Role: ${escapeHTML(profile?.role || "member")}</p>
      <button class="primary" onclick="signOut()">Sign out</button>
    `);
    return;
  }

  openModal("Welcome to Temporary Storage", `
    <p class="muted">Sign in or create an account to access shared files.</p>
    <label>Email address</label>
    <input class="field" id="authEmail" type="email" placeholder="you@example.com">
    <label>Password</label>
    <input class="field" id="authPassword" type="password" placeholder="Password">
    <div class="auth-actions">
      <button class="primary" onclick="signIn()">Sign in</button>
      <button class="primary" onclick="signUp()">Create account</button>
    </div>
  `);
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
  })[c]);
}

async function signIn() {
  const email = $("authEmail").value.trim();
  const password = $("authPassword").value;

  if (!email || !password) return toast("Enter email and password");

  const { error } = await db.auth.signInWithPassword({ email, password });
  if (error) return toast(error.message);

  closeModal();
  await start();
  toast("Signed in successfully");
}

async function signUp() {
  const email = $("authEmail").value.trim();
  const password = $("authPassword").value;
  if (!email || !password) return toast("Enter email and password");
  if (password.length < 8) return toast("Password must be at least 8 characters");

  // Use the email prefix as the default display name.
  const defaultName = email.split("@")[0] || "Member";
  const { data, error } = await db.auth.signUp({
    email,
    password,
    options: { data: { display_name: defaultName } }
  });

  if (error) return toast(error.message);

  if (data.session) {
    closeModal();
    await start();
    toast("Account created");
  } else {
    openModal("Check your email", `
      <p>Registration submitted. Confirm your email, then return here and sign in.</p>
      <button class="primary" onclick="showAccount()">Back to sign in</button>
    `);
  }
}

async function signOut() {
  const { error } = await db.auth.signOut();
  if (error) return toast(error.message);

  currentUser = null;
  profile = null;
  hostMode = false;
  closeModal();

  if (realtimeChannel) {
    await db.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
  $("accountButton").textContent = "Account";
  toast("Signed out");
  showAccount();
}

function makeItem(file) {
  const row = document.createElement("div");
  row.className = "file-item";
  row.dataset.path = file.path || file.id;
  row.dataset.itemId = file.id;
  row.dataset.itemType = file.type;

  const icon = document.createElement("div");
  icon.className = "file-icon";
  icon.textContent = fileIcon(file);

  const info = document.createElement("div");
  info.className = "file-info";

  const name = document.createElement("div");
  name.className = "file-name";
  name.textContent = file.name;

  const meta = document.createElement("div");
  meta.className = "file-meta";

  if (file.type === "folder") {
    meta.textContent = "Folder · " + (file.shared_by || "Shared");
  } else {
    meta.textContent = sizeText(file.size) + " · Shared by " + (file.shared_by || "Member");
  }

  info.append(name, meta);

  if (file.expires_at) {
    const expiration = document.createElement("span");
    expiration.className = "expiration";
    expiration.textContent = "Expires: " + dateText(file.expires_at) +
      " · " + remainingText(file.expires_at);
    info.append(expiration);
  }

  const actions = document.createElement("div");
  actions.className = "file-actions";

  if (file.type === "folder") {
    row.classList.add("folder-item");
    const open = document.createElement("button");
    open.className = "action";
    open.textContent = "›";
    open.title = "Open folder";
    open.onclick = (event) => {
      event.stopPropagation();
      currentFolderId = file.id;
      currentPath = file.path || file.name;
      loadFiles();
    };
    actions.append(open);

    const folderDownload = document.createElement("button");
    folderDownload.className = "action";
    folderDownload.textContent = "↓";
    folderDownload.title = "Download folder as ZIP";
    folderDownload.setAttribute("aria-label", "Download folder " + file.name);
    folderDownload.onclick = event => {
      event.stopPropagation();
      downloadFolder(file);
    };
    actions.append(folderDownload);

    row.onclick = () => {
      currentFolderId = file.id;
      currentPath = file.path || file.name;
      loadFiles();
    };
  } else {
    const preview = document.createElement("button");
    preview.className = "action";
    preview.textContent = "◉";
    preview.title = "Preview in website";
    preview.setAttribute("aria-label", "Preview " + file.name);
    preview.onclick = event => {
      event.stopPropagation();
      previewFile(file);
    };
    actions.append(preview);

    const download = document.createElement("button");
    download.className = "action";
    download.textContent = "↓";
    download.title = "Download";
    download.onclick = (event) => {
      event.stopPropagation();
      downloadFile(file);
    };
    actions.append(download);

    if (hostMode || file.owner_id === currentUser?.id) {
      const rename = document.createElement("button");
      rename.className = "action";
      rename.textContent = "✎";
      rename.title = "Rename";
      rename.onclick = (event) => {
        event.stopPropagation();
        renameFile(file);
      };
      actions.append(rename);
    }
  }

  if (hostMode || file.owner_id === currentUser?.id) {
    const del = document.createElement("button");
    del.className = "action";
    del.textContent = "×";
    del.title = "Delete";
    del.onclick = (event) => {
      event.stopPropagation();
      deleteItem(file);
    };
    actions.append(del);
  }

  row.append(icon, info, actions);

  if (hostMode || file.owner_id === currentUser?.id) {
    row.addEventListener("contextmenu", event => event.preventDefault());
    row.addEventListener("pointerdown", () => {
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        suppressNextItemClick = true;
        toggleDeleteSelection(file, row);
        if (navigator.vibrate) navigator.vibrate(35);
      }, 550);
    });
    ["pointerup", "pointercancel", "pointerleave"].forEach(type =>
      row.addEventListener(type, () => clearTimeout(longPressTimer))
    );
    row.addEventListener("click", event => {
      if (suppressNextItemClick) {
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressNextItemClick = false;
        return;
      }
      if (selectedItems.size) {
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleDeleteSelection(file, row);
      }
    }, true);
  }
  if (selectedItems.has(file.id)) row.classList.add("selected-for-delete");
  return row;
}

function toggleDeleteSelection(file, row) {
  if (selectedItems.has(file.id)) selectedItems.delete(file.id);
  else selectedItems.set(file.id, file);
  row.classList.toggle("selected-for-delete", selectedItems.has(file.id));
  updateDeleteSelectionBar();
}

function updateDeleteSelectionBar() {
  let bar = document.getElementById("deleteSelectionBar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "deleteSelectionBar";
    bar.className = "selection-toolbar";
    const toolbar = document.querySelector("#files .toolbar");
    if (toolbar) toolbar.insertAdjacentElement("afterend", bar);
  }
  if (!bar) return;
  bar.replaceChildren();
  if (!selectedItems.size) {
    bar.classList.remove("visible");
    return;
  }
  bar.classList.add("visible");
  const label = document.createElement("span");
  label.textContent = selectedItems.size + " selected";
  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  cancel.onclick = clearDeleteSelection;
  const remove = document.createElement("button");
  remove.className = "bulk-delete";
  remove.textContent = "Delete selected";
  remove.onclick = confirmDeleteSelection;
  bar.append(label, cancel, remove);
}

function clearDeleteSelection() {
  selectedItems.clear();
  document.querySelectorAll(".selected-for-delete").forEach(row =>
    row.classList.remove("selected-for-delete")
  );
  updateDeleteSelectionBar();
}

async function confirmDeleteSelection() {
  const items = [...selectedItems.values()];
  if (!items.length) return;
  openModal("Delete selected items?", `
    <div class="delete-warning-icon">!</div>
    <div class="delete-message">Delete ${items.length} selected item(s)?</div>
    <div class="delete-detail">Folders and their contents will also be deleted. This cannot be undone.</div>
    <div class="delete-actions">
      <button class="delete-cancel" onclick="closeModal()">Cancel</button>
      <button class="delete-confirm" id="confirmBulkDelete">Delete selected</button>
    </div>
  `);
  document.querySelector(".modal-card")?.classList.add("delete-dialog");
  $("confirmBulkDelete").onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = "Deleting...";
    try {
      for (const file of items) {
        if (!hostMode && file.owner_id !== currentUser.id) throw new Error("You can only delete your own items");
        if (file.type === "folder") {
          const descendants = allFolders.filter(f =>
            f.id === file.id || (f.path && file.path && f.path.startsWith(file.path + "/"))
          );
          const ids = descendants.map(f => f.id);
          const { data: files, error } = await db.from("shared_files")
            .select("storage_path").in("folder_id", ids.length ? ids : [file.id]);
          if (error) throw error;
          const paths = (files || []).map(f => f.storage_path).filter(Boolean);
          for (let i = 0; i < paths.length; i += 100) {
            const { error: storageError } = await db.storage.from(BUCKET).remove(paths.slice(i, i + 100));
            if (storageError) throw storageError;
          }
          const { error: folderError } = await db.from("shared_folders").delete().eq("id", file.id);
          if (folderError) throw folderError;
        } else {
          const { error: storageError } = await db.storage.from(BUCKET).remove([file.storage_path]);
          if (storageError) throw storageError;
          const { error } = await db.from("shared_files").delete().eq("id", file.id);
          if (error) throw error;
        }
      }
      closeModal();
      clearDeleteSelection();
      toast("Selected items deleted");
      await refreshAll();
    } catch (error) {
      button.disabled = false;
      button.textContent = "Delete selected";
      toast("Delete failed: " + error.message);
      await refreshAll();
    }
  };
}

function renderList(element, files) {
  element.replaceChildren();

  if (!files.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Nothing here yet. Upload a file or create a folder.";
    element.append(empty);
    return;
  }

  files.forEach(file => element.append(makeItem(file)));
  updateDeleteSelectionBar();
}

function renderFiles() {
  const search = $("search").value.toLowerCase();
  renderList(
    $("filesList"),
    allFiles.filter(f => f.name.toLowerCase().includes(search))
  );
}

function renderCrumb() {
  const el = $("crumb");
  el.replaceChildren();

  const root = document.createElement("button");
  root.textContent = "Home";
  root.onclick = () => {
    currentPath = "";
    currentFolderId = null;
    loadFiles();
  };
  el.append(root);

  const parts = currentPath.split("/").filter(Boolean);
  let accumulated = "";

  parts.forEach((part, index) => {
    el.append(document.createTextNode(" / "));
    accumulated = accumulated ? accumulated + "/" + part : part;

    const button = document.createElement("button");
    button.textContent = part;

    const target = allFolders.find(f => f.path === accumulated);
    button.onclick = () => {
      currentPath = accumulated;
      currentFolderId = target?.id || null;
      loadFiles();
    };
    el.append(button);
  });
}

function getPath(folderId) {
  if (!folderId) return "";

  const folder = allFolders.find(f => f.id === folderId);
  if (!folder) return "";
  return folder.path || folder.name;
}

async function loadFiles() {
  if (!currentUser) return;

  try {
    const [foldersResult, filesResult, profilesResult] = await Promise.all([
      db.from("shared_folders").select("*").order("name"),
      db.from("shared_files").select("*").order("name"),
      db.from("profiles").select("id,display_name")
    ]);

    if (foldersResult.error) throw foldersResult.error;
    if (filesResult.error) throw filesResult.error;
    if (profilesResult.error) throw profilesResult.error;

    const profileNames = new Map(
      (profilesResult.data || []).map(p => [p.id, p.display_name || "Member"])
    );
    const folderMap = new Map();
    const pending = [...foldersResult.data];

    while (pending.length) {
      let progress = false;

      for (let i = pending.length - 1; i >= 0; i--) {
        const folder = pending[i];
        if (!folder.parent_id || folderMap.has(folder.parent_id)) {
          const parentPath = folder.parent_id
            ? folderMap.get(folder.parent_id).path
            : "";
          folder.path = parentPath ? parentPath + "/" + folder.name : folder.name;
          folderMap.set(folder.id, folder);
          pending.splice(i, 1);
          progress = true;
        }
      }

      if (!progress) break;
    }

    allFolders = [...folderMap.values()];

    const folderPath = currentFolderId
      ? folderMap.get(currentFolderId)?.path
      : "";

    if (currentFolderId && !folderPath) {
      currentFolderId = null;
      currentPath = "";
    }

    currentPath = folderPath || "";

    const folders = allFolders
      .filter(f => (f.parent_id || null) === currentFolderId)
      .map(f => ({
        ...f,
        type: "folder",
        path: f.path,
        shared_by: profileNames.get(f.owner_id) || "Member"
      }));

    const files = filesResult.data
      .filter(f => (f.folder_id || null) === currentFolderId)
      .map(f => ({
        ...f,
        type: "file",
        path: f.id,
        shared_by: profileNames.get(f.owner_id) || "Member"
      }));

    allFiles = [...folders, ...files];

    renderCrumb();
    renderFiles();
    await loadStorageUsage();
  } catch (e) {
    toast("Could not load files: " + e.message);
  }
}

async function loadStorageUsage() {
  const { data, error } = await db
    .from("shared_files")
    .select("size");

  if (error) throw error;

  storageUsed = data.reduce((sum, f) => sum + Number(f.size || 0), 0);
  $("storage").textContent =
    sizeText(storageUsed) + " / " + sizeText(STORAGE_LIMIT);
}

function timeAgo(value) {
  const elapsed = Math.max(0, Date.now() - new Date(value).getTime());
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + (minutes === 1 ? " minute ago" : " minutes ago");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
  const days = Math.floor(hours / 24);
  if (days < 7) return days + (days === 1 ? " day ago" : " days ago");
  return dateText(value);
}

async function loadRecent() {
  if (!currentUser) return;

  const container = $("recent");
  if (!container) return;

  try {
    const [filesResult, foldersResult, profilesResult] = await Promise.all([
      db.from("shared_files")
        .select("id,name,owner_id,folder_id,created_at")
        .order("created_at", { ascending: false })
        .limit(100),
      db.from("shared_folders")
        .select("id,name,owner_id,parent_id,created_at")
        .order("created_at", { ascending: false })
        .limit(200),
      db.from("profiles").select("id,display_name")
    ]);

    if (filesResult.error) throw filesResult.error;
    if (foldersResult.error) throw foldersResult.error;
    if (profilesResult.error) throw profilesResult.error;

    const profiles = new Map(
      (profilesResult.data || []).map(p => [p.id, p.display_name || "Member"])
    );
    const folders = new Map(
      (foldersResult.data || []).map(folder => [folder.id, folder])
    );

    function folderPath(folderId) {
      const parts = [];
      const visited = new Set();
      let folder = folders.get(folderId);
      while (folder && !visited.has(folder.id)) {
        visited.add(folder.id);
        parts.unshift(folder.name);
        folder = folder.parent_id ? folders.get(folder.parent_id) : null;
      }
      return parts.join(" / ") || "Root folder";
    }

    const items = [
      ...(filesResult.data || []).map(item => ({ ...item, type: "file" })),
      ...(foldersResult.data || [])
        .filter(item => item.parent_id === null)
        .map(item => ({ ...item, type: "folder" }))
    ].sort((a, b) =>
      new Date(b.created_at || 0).getTime() -
      new Date(a.created_at || 0).getTime()
    ).slice(0, 30);

    container.replaceChildren();

    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No files or folders yet.";
      container.append(empty);
      return;
    }

    items.forEach(item => {
      const row = document.createElement("div");
      row.className = "file-item recent-notification";

      const icon = document.createElement("div");
      icon.className = "file-icon";
      icon.textContent = item.type === "folder" ? "📁" : "📄";

      const info = document.createElement("div");
      info.className = "file-info";

      const activity = document.createElement("div");
      activity.className = "file-name recent-activity";
      const uploader = profiles.get(item.owner_id) || "A member";
      activity.textContent = item.type === "file"
        ? uploader + " uploaded a file · " + timeAgo(item.created_at)
        : uploader + " created a folder · " + timeAgo(item.created_at);

      const name = document.createElement("div");
      name.className = "file-meta recent-filename";
      name.textContent = item.name || "Unnamed item";

      const folder = document.createElement("div");
      folder.className = "file-meta recent-folder";
      folder.textContent = item.type === "file"
        ? "Folder: " + folderPath(item.folder_id)
        : "Folder: " + item.name;

      info.append(activity, name, folder);
      row.append(icon, info);
      container.append(row);
    });
  } catch (e) {
    toast("Recent uploads: " + e.message);
  }
}

async function loadHistory() {
  if (!currentUser) return;

  const container = $("historyList");
  if (!container) return;

  container.innerHTML = '<div class="empty">Loading history...</div>';

  try {
    const { data, error } = await db
      .from("activity")
      .select("*")
      .eq("actor_id", currentUser.id)
      .order("created_at", { ascending: false })
      .limit(500);

    if (error) throw error;

    container.replaceChildren();

    if (!data || !data.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No activity recorded yet.";
      container.append(empty);
      return;
    }

    data.forEach(activity => {
      const row = document.createElement("div");
      row.className = "file-item";

      const icon = document.createElement("div");
      icon.className = "file-icon";

      const action = String(activity.action || "").toLowerCase();
      icon.textContent = activity.item_type === "folder"
        ? "📁"
        : action.includes("delete") ? "🗑️" : "📄";

      const info = document.createElement("div");
      info.className = "file-info";

      const name = document.createElement("div");
      name.className = "file-name";
      name.textContent = activity.item_name || "Shared item";

      const meta = document.createElement("div");
      meta.className = "file-meta";
      meta.textContent =
        String(activity.action || "updated").replaceAll("_", " ") +
        " · " + dateText(activity.created_at);

      info.append(name, meta);
      row.append(icon, info);
      container.append(row);
    });

  } catch (e) {
    container.innerHTML = '<div class="empty">Could not load history.</div>';
    toast("History: " + e.message);
  }
}


async function renameFile(file) {
  if (!currentUser) return showAccount();
  if (!hostMode && file.owner_id !== currentUser.id) {
    return toast("You can only rename your own files");
  }

  openModal("Rename file", `
    <label>New file name</label>
    <input class="field" id="renameFileName" maxlength="255"
      value="${escapeHTML(file.name)}" placeholder="File name">
    <div class="auth-actions">
      <button class="delete-cancel" onclick="closeModal()">Cancel</button>
      <button class="primary" id="confirmRenameButton">Save name</button>
    </div>
  `);

  const input = $("renameFileName");
  input?.focus();
  input?.select();

  $("confirmRenameButton").onclick = async () => {
    const button = $("confirmRenameButton");
    const newName = input.value.trim();

    if (!newName) return toast("Enter a file name");
    if (/[\/\\\\]/.test(newName)) return toast("File names cannot contain / or \\\\");
    if (newName === file.name) return closeModal();

    button.disabled = true;
    button.textContent = "Saving...";

    try {
      const { error } = await db
        .from("shared_files")
        .update({ name: newName })
        .eq("id", file.id);

      if (error) throw error;

      closeModal();
      toast("File renamed");
      await refreshAll();
      if ($("history")?.classList.contains("active")) await loadHistory();
    } catch (e) {
      button.disabled = false;
      button.textContent = "Save name";
      toast("Rename failed: " + e.message);
    }
  };
}

async function clearHistory() {
  if (!currentUser) return showAccount();

  openModal("Clear your history?", `
    <p>This permanently deletes your activity history. It will not delete your files or folders, or anyone else's history.</p>
    <div class="delete-actions">
      <button class="delete-cancel" onclick="closeModal()">Cancel</button>
      <button class="delete-confirm" id="confirmClearHistory">Clear history</button>
    </div>
  `);

  const button = $("confirmClearHistory");
  button.onclick = async () => {
    button.disabled = true;
    button.textContent = "Clearing...";

    try {
      const { error } = await db
        .from("activity")
        .delete()
        .eq("actor_id", currentUser.id);

      if (error) throw error;

      closeModal();
      await loadHistory();
      toast("Your history was cleared");
    } catch (e) {
      button.disabled = false;
      button.textContent = "Clear history";
      toast("Could not clear history: " + e.message);
    }
  };
}

async function loadUploads() {
  if (!currentUser) return;

  try {
    const [filesResult, profilesResult] = await Promise.all([
      db.from("shared_files").select("*").order("created_at", { ascending: false }),
      db.from("profiles").select("id,display_name")
    ]);

    if (filesResult.error) throw filesResult.error;
    if (profilesResult.error) throw profilesResult.error;

    const profileNames = new Map(
      (profilesResult.data || []).map(p => [p.id, p.display_name || "Member"])
    );
    const items = (filesResult.data || []).map(f => ({
      ...f,
      type: "file",
      path: f.id,
      shared_by: profileNames.get(f.owner_id) || "Member"
    }));

    renderList($("uploadList"), items);
  } catch (e) {
    toast("Uploads: " + e.message);
  }
}

function newFolder() {
  if (!currentUser) return showAccount();

  openModal("Create new folder", `
    <label>Folder name</label>
    <input class="field" id="folderName" maxlength="120" placeholder="e.g. Documents">
    <button class="primary" onclick="saveFolder()">Create folder</button>
  `);
}

async function saveFolder() {
  const name = $("folderName").value.trim();
  if (!name) return toast("Enter a folder name");
  if (name.includes("/")) return toast("Folder name cannot contain /");

  const button = document.querySelector("#modalBody .primary");
  if (!button || button.disabled) return;

  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> Creating folder...';

  try {
    const { error } = await db.from("shared_folders").insert({
      owner_id: currentUser.id,
      parent_id: currentFolderId,
      name
    });

    if (error) throw error;

    button.innerHTML = '<span class="success-animation">✓</span> Created';
    toast("Folder created · Expires in 48 hours");
    await refreshAll();
    setTimeout(closeModal, 450);
  } catch (e) {
    button.disabled = false;
    button.textContent = "Create folder";
    toast("Could not create folder: " + e.message);
  }
}

function newText() {
  if (!currentUser) return showAccount();

  openModal("Create text file", `
    <label>File name</label>
    <input class="field" id="textName" placeholder="Notes.txt">
    <label>Content</label>
    <textarea class="field" id="textContent" rows="5" placeholder="Write something..."></textarea>
    <button class="primary" onclick="saveText()">Create file</button>
  `);
}

async function saveText() {
  const name = $("textName").value.trim();
  if (!name) return toast("Enter a file name");

  const content = $("textContent").value;
  const file = new File([content], name, { type: "text/plain" });

  closeModal();
  await uploadFiles([file]);
}

async function getOrCreateUserFolder() {
  const folderName = String(
    profile?.display_name || currentUser?.email?.split("@")[0] || "Member"
  ).trim().slice(0, 120) || "Member";

  const { data: existing, error: findError } = await db
    .from("shared_folders")
    .select("id")
    .eq("owner_id", currentUser.id)
    .is("parent_id", null)
    .eq("name", folderName)
    .limit(1)
    .maybeSingle();

  if (findError) throw findError;
  if (existing) return existing.id;

  const { data: created, error: createError } = await db
    .from("shared_folders")
    .insert({
      owner_id: currentUser.id,
      parent_id: null,
      name: folderName
    })
    .select("id")
    .single();

  if (createError) throw createError;
  return created.id;
}

async function ensureFolderPath(relativePath, baseFolderId = currentFolderId) {
  let parentId = baseFolderId;

  const parts = relativePath.split("/").filter(Boolean);

  for (const name of parts) {
    const { data, error } = await db
      .from("shared_folders")
      .select("id")
      .eq("parent_id", parentId)
      .eq("name", name)
      .maybeSingle();

    if (error) throw error;

    if (data) {
      parentId = data.id;
      continue;
    }

    const { data: created, error: createError } = await db
      .from("shared_folders")
      .insert({
        owner_id: currentUser.id,
        parent_id: parentId,
        name
      })
      .select("id")
      .single();

    if (createError) throw createError;
    parentId = created.id;
  }

  return parentId;
}

function xhrUpload(file, storagePath, token, progressCallback) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const encodedPath = storagePath.split("/").map(encodeURIComponent).join("/");

    xhr.open(
      "POST",
      window.HOTSPOT_SUPABASE_URL +
      "/storage/v1/object/" + BUCKET + "/" + encodedPath
    );

    xhr.setRequestHeader("apikey", window.HOTSPOT_SUPABASE_KEY);
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.setRequestHeader("x-upsert", "false");
    xhr.timeout = 30 * 60 * 1000;

    xhr.upload.onprogress = event => {
      if (event.lengthComputable) {
        progressCallback(event.loaded, event.total);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        let message = "Storage upload failed (" + xhr.status + ")";
        try {
          const body = JSON.parse(xhr.responseText);
          message = body.message || body.error || message;
        } catch {}
        reject(new Error(message));
      }
    };

    xhr.onerror = () => reject(new Error("Network connection failed"));
    xhr.ontimeout = () => reject(new Error("Upload timed out"));
    xhr.send(file);
  });
}

async function chooseFolderUpload() {
  if (!currentUser) return showAccount();

  if (typeof window.showDirectoryPicker === "function") {
    try {
      const root = await window.showDirectoryPicker({ mode: "read" });
      const files = [];
      openModal("Scanning folder", `
        <p><span class="spinner"></span>Reading folder contents. This may take a while for folders with thousands of files.</p>
        <div class="progress-panel">
          <div class="progress-header"><span id="folderScanStatus">Preparing folder scan...</span><b id="folderScanCount">0 files</b></div>
          <div class="progress-track"><div class="progress-fill" style="width:35%;animation:progressShine 1.2s linear infinite"></div></div>
          <p class="muted">Keep this page open. Uploading has not started yet.</p>
        </div>
      `);

      async function collectFiles(directory, relativePath) {
        for await (const [entryName, entry] of directory.entries()) {
          if (entry.kind === "directory") {
            await collectFiles(entry, relativePath ? relativePath + "/" + entryName : entryName);
          } else if (entry.kind === "file") {
            const file = await entry.getFile();
            Object.defineProperty(file, "webkitRelativePath", {
              value: relativePath ? relativePath + "/" + entryName : entryName,
              configurable: true
            });
            files.push(file);
            if (files.length % 50 === 0) {
              const count = $("folderScanCount");
              const status = $("folderScanStatus");
              if (count) count.textContent = files.length.toLocaleString() + " files";
              if (status) status.textContent = "Scanning " + (entryName || "files") + "...";
              await new Promise(resolve => setTimeout(resolve, 0));
            }
          }
        }
      }

      await collectFiles(root, root.name || "");
      if (!files.length) {
        closeModal();
        toast("That folder is empty. Choose a folder containing files.");
        return;
      }
      const count = $("folderScanCount");
      const status = $("folderScanStatus");
      if (count) count.textContent = files.length.toLocaleString() + " files";
      if (status) status.textContent = "Folder scan complete. Preparing upload...";
      await new Promise(resolve => setTimeout(resolve, 150));
      await uploadFiles(files);
      return;
    } catch (error) {
      closeModal();
      if (error?.name === "AbortError") return;
      console.warn("Directory picker did not return files; trying browser folder input.", error);
      toast("Folder access was not returned. Trying the alternate folder picker...");
    }
  }

  const input = $("folderInput");
  if (!input) return toast("Folder picker is unavailable.");
  input.setAttribute("webkitdirectory", "");
  input.setAttribute("directory", "");
  input.multiple = true;
  input.value = "";
  input.click();
}

function handleFolderSelection(input) {
  const files = input && input.files ? Array.from(input.files) : [];
  if (!files.length) {
    toast("Android returned an empty folder selection. Try opening the folder picker in Chrome, or use Upload to select files.");
    if (input) input.value = "";
    return;
  }
  // File objects remain readable after resetting the input.
  if (input) input.value = "";
  uploadFiles(files).catch(error => {
    console.error("Folder upload could not start:", error);
    toast("Could not start folder upload: " + (error?.message || "Unknown error"));
  });
}

async function uploadFiles(files) {
  if (!currentUser) return showAccount();
  if (!files || !files.length) return;

  const list = Array.from(files);
  const totalSize = list.reduce((sum, f) => sum + f.size, 0);

  if (storageUsed + totalSize > STORAGE_LIMIT) {
    return toast("Not enough shared storage space");
  }

  const { data: sessionData } = await db.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) return toast("Please sign in again");

  openModal("Upload files", `
    <p><b>${list.length.toLocaleString()} file(s)</b> · ${sizeText(totalSize)}</p>
    <p class="muted">Files expire 48 hours after upload. Up to 4 files upload simultaneously.</p>
    <div id="uploadProgress" class="progress-panel">
      <div class="progress-header">
        <span id="progressStatus"><span class="spinner"></span>Preparing folders...</span>
        <b id="progressPercent">0%</b>
      </div>
      <div class="progress-track"><div id="progressFill" class="progress-fill"></div></div>
      <div class="progress-detail">
        <span id="progressBytes">0 B uploaded</span>
        <span id="progressFiles">0 / ${list.length.toLocaleString()} files</span>
      </div>
    </div>
    <div id="uploadResult"></div>
    <button class="primary" id="confirmUpload">Start upload</button>
  `);

  $("confirmUpload").onclick = async () => {
    const button = $("confirmUpload");
    button.disabled = true;
    button.textContent = "Preparing...";
    const fill = $("progressFill");
    const percent = $("progressPercent");
    const bytes = $("progressBytes");
    const status = $("progressStatus");
    const fileCount = $("progressFiles");
    const result = $("uploadResult");

    let completed = 0;
    let failed = 0;
    let uploaded = 0;
    let completedBytes = 0;
    let nextIndex = 0;
    let shownErrors = 0;
    const activeProgress = new Map();

    const updateProgress = () => {
      let activeBytes = 0;
      for (const value of activeProgress.values()) activeBytes += value;
      const overall = Math.min(totalSize, completedBytes + activeBytes);
      const value = totalSize ? Math.min(100, Math.round(overall / totalSize * 100)) : Math.round((completed + failed) / list.length * 100);
      fill.style.width = value + "%";
      percent.textContent = value + "%";
      bytes.textContent = sizeText(completedBytes) + " complete";
      fileCount.textContent = (completed + failed).toLocaleString() + " / " + list.length.toLocaleString() + " files";
    };

    try {
      // Resolve each distinct destination folder once before starting parallel transfers.
      status.innerHTML = '<span class="spinner"></span>Preparing folder structure...';
      const selectedFolder = currentFolderId
        ? allFolders.find(folder => folder.id === currentFolderId)
        : null;
      const baseFolderId = selectedFolder?.owner_id === currentUser.id
        ? currentFolderId
        : await getOrCreateUserFolder();

      const folderCache = new Map();
      const prepared = [];
      for (let i = 0; i < list.length; i++) {
        const file = list[i];
        const parts = (file.webkitRelativePath || file.name).split("/").filter(Boolean);
        const filename = parts.pop();
        const relativeFolder = parts.join("/");
        let parentId = baseFolderId;
        if (relativeFolder) {
          if (!folderCache.has(relativeFolder)) {
            folderCache.set(relativeFolder, ensureFolderPath(relativeFolder, baseFolderId));
          }
          parentId = await folderCache.get(relativeFolder);
        }
        prepared.push({
          file,
          filename,
          parentId,
          fileId: crypto.randomUUID()
        });
        if ((i + 1) % 100 === 0) {
          status.innerHTML = '<span class="spinner"></span>Preparing folders · ' + (i + 1).toLocaleString() + ' / ' + list.length.toLocaleString();
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }

      status.innerHTML = '<span class="spinner"></span>Uploading with 4 workers...';
      button.textContent = "Uploading...";

      const worker = async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= prepared.length) return;
          const item = prepared[index];
          const { file, filename, parentId, fileId } = item;
          const storagePath = currentUser.id + "/" + fileId + "/" + filename;
          activeProgress.set(index, 0);
          status.textContent = "Uploading " + filename + " · " + (completed + failed + 1).toLocaleString() + " of " + list.length.toLocaleString();

          try {
            await xhrUpload(file, storagePath, token, loaded => {
              activeProgress.set(index, loaded);
              updateProgress();
            });

            const { error } = await db.from("shared_files").insert({
              id: fileId,
              owner_id: currentUser.id,
              folder_id: parentId,
              name: filename,
              storage_path: storagePath,
              size: file.size,
              mime_type: file.type || "application/octet-stream"
            });

            if (error) {
              await db.storage.from(BUCKET).remove([storagePath]);
              throw error;
            }

            completed++;
            uploaded += file.size;
            completedBytes += file.size;
          } catch (e) {
            failed++;
            if (shownErrors < 20) {
              result.textContent += filename + ": " + (e?.message || "Upload failed") + "\\n";
              shownErrors++;
            }
            console.error("Upload failed for " + filename, e);
          } finally {
            activeProgress.delete(index);
            updateProgress();
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(4, prepared.length) }, () => worker()));
    } catch (e) {
      console.error("Upload preparation failed", e);
      status.textContent = "Could not prepare upload: " + (e?.message || "Unknown error");
      button.disabled = false;
      button.textContent = "Try again";
      return;
    }

    status.textContent = failed ? "Upload finished with errors" : "Upload complete";
    percent.textContent = Math.round((completed + failed) / list.length * 100) + "%";
    fill.style.width = percent.textContent;
    bytes.textContent = sizeText(uploaded) + " uploaded";
    fileCount.textContent = completed.toLocaleString() + " uploaded · " + failed.toLocaleString() + " failed";
    button.disabled = false;
    button.textContent = "Done";
    button.onclick = closeModal;

    await refreshAll();
    toast(completed.toLocaleString() + " uploaded · " + failed.toLocaleString() + " failed");
  };
}


function setupImageZoom() {
  const image = document.querySelector(".file-preview-image");
  const area = document.querySelector(".file-preview-center");
  if (!image || !area) return;
  let scale = 1;
  let startDistance = 0;
  let startScale = 1;
  const apply = () => {
    image.style.transform = "scale(" + scale + ")";
    image.style.cursor = scale > 1 ? "grab" : "zoom-in";
    area.classList.toggle("zoomed", scale > 1);
  };
  const change = amount => {
    scale = Math.max(1, Math.min(5, scale + amount));
    apply();
  };
  document.getElementById("imageZoomIn")?.addEventListener("click", () => change(0.25));
  document.getElementById("imageZoomOut")?.addEventListener("click", () => change(-0.25));
  document.getElementById("imageZoomReset")?.addEventListener("click", () => { scale = 1; apply(); });
  const distance = touches => Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY
  );
  area.addEventListener("touchstart", event => {
    if (event.touches.length === 2) {
      startDistance = distance(event.touches);
      startScale = scale;
    }
  }, { passive:true });
  area.addEventListener("touchmove", event => {
    if (event.touches.length === 2 && startDistance) {
      event.preventDefault();
      scale = Math.max(1, Math.min(5, startScale * distance(event.touches) / startDistance));
      apply();
    }
  }, { passive:false });
  area.addEventListener("touchend", event => {
    if (event.touches.length < 2) startDistance = 0;
  }, { passive:true });
  apply();
}

async function previewFile(file) {
  try {
    const { data, error } = await db.storage
      .from(BUCKET)
      .createSignedUrl(file.storage_path, 300);

    if (error) throw error;
    const url = data.signedUrl;
    const name = file.name || "File";
    const mime = (file.mime_type || "").toLowerCase();
    const ext = name.split(".").pop().toLowerCase();
    const imageExt = ["jpg","jpeg","png","gif","webp","bmp","svg"];
    const videoExt = ["mp4","webm","ogv","mov","m4v"];
    const audioExt = ["mp3","wav","ogg","m4a","aac","flac"];
    const textExt = ["txt","md","csv","json","log","xml","html","css","js"];
    let content = "";

    if (mime.startsWith("image/") || imageExt.includes(ext)) {
      content = '<div class="file-preview-center"><img class="file-preview-image" src="' + url + '" alt="' + escapeHTML(name) + '"></div>';
    } else if (mime.startsWith("video/") || videoExt.includes(ext)) {
      content = '<video class="file-preview-media" controls playsinline src="' + url + '"></video>';
    } else if (mime.startsWith("audio/") || audioExt.includes(ext)) {
      content = '<div class="file-preview-audio"><div class="big-icon">♫</div><audio controls src="' + url + '"></audio></div>';
    } else if (mime === "application/pdf" || ext === "pdf") {
      content = '<iframe class="file-preview-pdf" src="' + url + '#toolbar=1" title="' + escapeHTML(name) + '"></iframe>';
    } else if (mime.startsWith("text/") || textExt.includes(ext)) {
      openModal("Preview · " + name, '<div class="file-preview-text">Loading preview...</div>');
      const response = await fetch(url);
      if (!response.ok) throw new Error("Could not load file preview");
      const text = await response.text();
      const target = document.querySelector(".file-preview-text");
      if (target) target.textContent = text.slice(0, 500000);
      return;
    } else {
      return toast("Preview is not supported for this file type. Use Download instead.");
    }

    openModal("Preview · " + name,
      (mime.startsWith("image/") || imageExt.includes(ext)
        ? '<div class="image-zoom-controls"><button type="button" id="imageZoomOut" aria-label="Zoom out">−</button><button type="button" id="imageZoomReset">Reset</button><button type="button" id="imageZoomIn" aria-label="Zoom in">+</button></div>'
        : '') +
      '<div class="file-preview">' + content + '</div>' +
      '<button class="primary" onclick="closeModal()">Close preview</button>');
    if (mime.startsWith("image/") || imageExt.includes(ext)) setupImageZoom();
  } catch (e) {
    toast("Could not preview file: " + e.message);
  }
}

async function ensureZipLibrary() {
  if (window.JSZip) return window.JSZip;
  if (window.__zipLibraryPromise) return window.__zipLibraryPromise;

  window.__zipLibraryPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js";
    script.onload = () => window.JSZip ? resolve(window.JSZip) : reject(new Error("ZIP library did not load"));
    script.onerror = () => reject(new Error("Could not load ZIP support. Check your internet connection."));
    document.head.appendChild(script);
  });
  return window.__zipLibraryPromise;
}

function folderContains(folder, candidate) {
  let current = candidate;
  const visited = new Set();
  while (current && !visited.has(current.id)) {
    if (current.id === folder.id) return true;
    visited.add(current.id);
    current = current.parent_id
      ? allFolders.find(item => item.id === current.parent_id)
      : null;
  }
  return false;
}

async function downloadFolder(folder) {
  if (!currentUser) return showAccount();

  const descendants = allFolders.filter(item => folderContains(folder, item));
  const folderIds = [folder.id, ...descendants.map(item => item.id)];
  const folderById = new Map(allFolders.map(item => [item.id, item]));

  openModal("Download folder?", `
    <div class="download-confirm-icon">↓</div>
    <div class="delete-message">Download this folder and everything inside it?</div>
    <div class="delete-detail download-file-name">${escapeHTML(folder.name)} · ZIP archive</div>
    <p class="muted">The folder structure will be preserved. Large folders may take some time to package.</p>
    <div id="folderDownloadStatus" class="muted"></div>
    <div class="delete-actions">
      <button class="delete-cancel" id="cancelFolderDownload">Cancel</button>
      <button class="primary" id="confirmFolderDownload">Download</button>
    </div>
  `);

  $("cancelFolderDownload").onclick = closeModal;
  $("confirmFolderDownload").onclick = async () => {
    const button = $("confirmFolderDownload");
    const cancel = $("cancelFolderDownload");
    const status = $("folderDownloadStatus");
    button.disabled = true;
    cancel.disabled = true;
    button.textContent = "Preparing...";
    try {
      const JSZip = await ensureZipLibrary();
      const zip = new JSZip();
      const folderRoot = zip.folder(folder.name);
      let files = [];
      const pageSize = 500;

      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await db.from("shared_files")
          .select("id,name,folder_id,storage_path,size,mime_type")
          .in("folder_id", folderIds)
          .order("name")
          .range(offset, offset + pageSize - 1);
        if (error) throw error;
        files.push(...(data || []));
        if (!data || data.length < pageSize) break;
      }

      if (!files.length) {
        closeModal();
        return toast("This folder is empty.");
      }

      let done = 0;
      let failed = 0;
      let next = 0;
      const errors = [];
      status.textContent = "Downloading 0 / " + files.length.toLocaleString() + " files...";
      button.textContent = "Downloading...";

      const worker = async () => {
        while (true) {
          const index = next++;
          if (index >= files.length) return;
          const item = files[index];
          try {
            const { data: signed, error: signedError } = await db.storage
              .from(BUCKET).createSignedUrl(item.storage_path, 600);
            if (signedError) throw signedError;
            const response = await fetch(signed.signedUrl);
            if (!response.ok) throw new Error("HTTP " + response.status);
            const blob = await response.blob();

            const parts = [];
            let current = folderById.get(item.folder_id);
            const visited = new Set();
            while (current && current.id !== folder.id && !visited.has(current.id)) {
              visited.add(current.id);
              parts.unshift(current.name);
              current = current.parent_id ? folderById.get(current.parent_id) : null;
            }
            const zipPath = [...parts, item.name].join("/");
            folderRoot.file(zipPath, blob, { binary: true });
          } catch (error) {
            failed++;
            if (errors.length < 10) errors.push(item.name + ": " + (error?.message || "Download failed"));
          } finally {
            done++;
            status.textContent = "Downloading " + done.toLocaleString() + " / " + files.length.toLocaleString() + " · " + failed + " failed";
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(3, files.length) }, () => worker()));
      if (!zip.files || !Object.keys(zip.files).length) throw new Error("No files could be added to the ZIP archive.");
      button.textContent = "Creating ZIP...";
      status.textContent = "Creating ZIP archive on this device...";
      const blob = await zip.generateAsync({
        type: "blob",
        compression: "STORE",
        streamFiles: true
      }, metadata => {
        status.textContent = "Creating ZIP · " + Math.round(metadata.percent) + "%";
      });

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = folder.name.replace(/[\\/:*?"<>|]/g, "_") + ".zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      closeModal();
      toast("Folder ZIP ready · " + done + " files · " + failed + " failed");
      if (errors.length) console.warn("Some folder files could not be included:", errors);
    } catch (error) {
      console.error("Folder download failed:", error);
      status.textContent = error?.message || "Folder download failed";
      button.disabled = false;
      cancel.disabled = false;
      button.textContent = "Try again";
    }
  };
}

function downloadFile(file) {
  const name = file.name || "File";
  openModal("Download file?", `
    <div class="download-confirm-icon">↓</div>
    <div class="delete-message">Do you want to download this file?</div>
    <div class="delete-detail download-file-name">${escapeHTML(name)}</div>
    <div class="delete-actions">
      <button class="delete-cancel" onclick="closeModal()">Cancel</button>
      <button class="primary" id="confirmDownloadButton">Download</button>
    </div>
  `);
  document.getElementById("confirmDownloadButton")?.addEventListener("click", () => confirmDownload(file));
}

async function confirmDownload(file) {
  const button = document.getElementById("confirmDownloadButton");
  if (button) {
    button.disabled = true;
    button.textContent = "Preparing...";
  }
  try {
    const { data, error } = await db.storage
      .from(BUCKET)
      .createSignedUrl(file.storage_path, 120, { download: file.name || true });

    if (error) throw error;

    const link = document.createElement("a");
    link.href = data.signedUrl;
    link.download = file.name || "download";
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    closeModal();
  } catch (e) {
    if (button) {
      button.disabled = false;
      button.textContent = "Try again";
    }
    toast("Download failed: " + e.message);
  }
}

async function deleteItem(file) {
  openModal(file.type === "folder" ? "Delete folder?" : "Delete file?", `
    <div class="delete-warning-icon">!</div>
    <div class="delete-message">Permanently delete "${escapeHTML(file.name)}"?</div>
    <div class="delete-detail">
      ${file.type === "folder"
        ? "Files and subfolders inside this folder will also be deleted."
        : "This file will be permanently removed from shared storage."}
      This cannot be undone.
    </div>
    <div class="delete-actions">
      <button class="delete-cancel" onclick="closeModal()">Cancel</button>
      <button class="delete-confirm" id="confirmDeleteButton">Delete</button>
    </div>
  `);

  document.querySelector(".modal-card")?.classList.add("delete-dialog");

  const button = $("confirmDeleteButton");
  button.onclick = () => performDelete(file, button);
}

async function performDelete(file, button) {
  if (button.disabled) return;
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> Deleting...';

  try {
    if (file.type === "folder") {
      const descendants = allFolders.filter(f =>
        f.id === file.id ||
        (f.path && file.path && f.path.startsWith(file.path + "/"))
      );

      const ids = descendants.map(f => f.id);
      const { data: files, error } = await db
        .from("shared_files")
        .select("id,storage_path")
        .in("folder_id", ids.length ? ids : [file.id]);

      if (error) throw error;

      if (files?.length) {
        const paths = files.map(f => f.storage_path).filter(Boolean);
        for (let i = 0; i < paths.length; i += 100) {
          const { error: storageError } = await db.storage
            .from(BUCKET).remove(paths.slice(i, i + 100));
          if (storageError) throw storageError;
        }
      }

      const { error: deleteError } = await db
        .from("shared_folders")
        .delete()
        .eq("id", file.id);

      if (deleteError) throw deleteError;
    } else {
      const { error: storageError } = await db.storage
        .from(BUCKET).remove([file.storage_path]);

      if (storageError) throw storageError;

      const { error } = await db
        .from("shared_files")
        .delete()
        .eq("id", file.id);

      if (error) throw error;
    }

    closeModal();

    const row = [...document.querySelectorAll(".file-item")]
      .find(el => el.dataset.itemId === file.id);

    if (row) {
      row.classList.add("removing");
      await new Promise(resolve => setTimeout(resolve, 260));
    }

    toast("Deleted successfully");
    await refreshAll();
  } catch (e) {
    button.disabled = false;
    button.textContent = "Delete";
    toast("Delete failed: " + e.message);
  }
}

async function refreshAll() {
  await Promise.all([
    loadFiles(),
    loadRecent(),
    loadUploads()
  ]);
}

function subscribeRealtime() {
  if (realtimeChannel) db.removeChannel(realtimeChannel);

  realtimeChannel = db.channel("hotspot-share-changes")
    .on("postgres_changes", {
      event: "*", schema: "public", table: "shared_files"
    }, refreshAll)
    .on("postgres_changes", {
      event: "*", schema: "public", table: "shared_folders"
    }, refreshAll)
    .on("postgres_changes", {
      event: "*", schema: "public", table: "activity"
    }, () => {
      loadRecent();
      loadUploads();
      if ($("history")?.classList.contains("active")) loadHistory();
    })
    .subscribe();
}

async function start() {
  try {
    const { data: sessionData, error: sessionError } =
      await db.auth.getSession();

    if (sessionError) throw sessionError;

    currentUser = sessionData.session?.user || null;

    if (!currentUser) {
      showAccount();
      return;
    }

    const { data, error } = await db
      .from("profiles")
      .select("*")
      .eq("id", currentUser.id)
      .single();

    if (error) throw error;

    profile = data;
    hostMode = profile.role === "admin";
    $("accountButton").textContent = profile.display_name;

    // Do not close unrelated modals during background startup.
    await refreshAll();
    subscribeRealtime();

  } catch (e) {
    toast("Startup error: " + e.message);
    showAccount();
  }
}

db.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_OUT" || event === "SIGNED_IN") {
    setTimeout(start, 0);
  }
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/static/sw.js").catch(() => {});
  });
}

start();
