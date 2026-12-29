// Opens the game folder, picked or dropped, and shows the status of it.
import * as store from "./store";
import { fillPicker } from "./picker";
import { state } from "./state";
import { cards, render } from "./trees";
import { $, message } from "./util";
import { setWorkers, startManager, tell } from "./workers";
import type { GameInfo, Source, Unit } from "./types";

// WT font glyphs (origin and event markers) that a normal font cannot draw
const clean = (name: string) => name.replace(/[␀-◿-]/g, "").trim();
// Some event units have no name in the game files: us_m551_football gives "M551 Football".
const nameOf = (u: Unit) => u.name !== u.id ? clean(u.name)
  : u.id.replace(/^[a-z]+_/, "").split("_").map((w) => (/\d/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
type Opened = { info?: GameInfo; error?: string };
let openSeq = 0; // the id of the newest open
export const opens = new Map<number, (r: Opened) => void>(); // open id -> its resolve
// The data of an older open that the manager holds while a newer open loads. The page shows it when the newer open fails.
let held: { info: GameInfo; src: Source; label: string } | null = null;
let saved: FileSystemDirectoryHandle | null = null; // the remembered folder
// The tooltip of the open button, only in the settings: on the start page the text above the button says it.
let openTip = "The War Thunder install folder (with aces.vromfs.bin) or an unpacked datamine (with aces.vromfs.bin_u)";

export function setupOpen() {
  if (!window.showDirectoryPicker) {
    // Firefox: a dropped folder or a folder input. Both give File objects that the page reads in the browser.
    // The input exists only here, so that browsers with the File System Access API never use it.
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.hidden = true;
    document.body.append(input);
    openTip = "The War Thunder install folder (with aces.vromfs.bin). The browser can call this an upload, "
      + "but the page reads the files on this computer and sends nothing.";
    $("#open").addEventListener("click", () => input.click());
    input.addEventListener("change", async () => {
      const list = [...input.files ?? []];
      input.value = ""; // else the same folder picked again gives no change event
      if (!list.length) return setStatus("The folder has no files: pick the War Thunder install folder", true);
      const root = list[0].webkitRelativePath.split("/")[0];
      const seq = ++readSeq;
      setStatus(`Reading ${root}…`);
      const files = new Map<string, File>();
      for (let i = 0; i < list.length; i++) {
        // An install has thousands of files: give the page time to draw between batches.
        if (i % 2000 === 1999) await new Promise((ok) => setTimeout(ok));
        const path = list[i].webkitRelativePath.slice(root.length + 1);
        const dir = path.slice(0, path.lastIndexOf("/") + 1);
        if (INSTALL_FILES.includes(path) || (dir === `${TANKS}/` && path.endsWith(".grp"))) files.set(path, list[i]);
      }
      await openFiles(seq, files, root);
    });
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    let clear = 0;
    addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      document.body.classList.add("dropping");
      // dragover comes all the time while the folder is over the page, also when it does not move
      clearTimeout(clear);
      clear = setTimeout(() => document.body.classList.remove("dropping"), 500);
    });
    addEventListener("drop", async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      document.body.classList.remove("dropping");
      const entry = e.dataTransfer?.items[0]?.webkitGetAsEntry();
      if (!entry?.isDirectory) return setStatus("Drop the War Thunder install folder", true);
      const seq = ++readSeq;
      let files: Map<string, File>;
      try {
        setStatus(`Reading ${entry.name}…`);
        files = await installFiles(entry as FileSystemDirectoryEntry);
      } catch (err) {
        if (seq === readSeq) setStatus(`Cannot read ${entry.name}: ${message(err)}`, true);
        return;
      }
      await openFiles(seq, files, entry.name);
    });
    const firefox = /Firefox\//.test(navigator.userAgent);
    $("#start-text").textContent = "Drag the install folder (the one with aces.vromfs.bin) from the file manager onto this page. "
      + "The page reads the files here and sends nothing. "
      + `${firefox ? "Firefox" : "This browser"} does not let the page keep access to the folder, so drop it again on each visit.`;
    $("#drop").hidden = $("#drop-note").hidden = false;
    $("#drop-note").textContent = `The button is slow${firefox ? " and can freeze Firefox for a time" : ""}: the browser first lists all files of the game, and it calls this an upload.`;
    $("#open").textContent = "Pick the folder (slow)";
    $("#open").classList.add("small");
    return;
  }
  $("#open").addEventListener("click", async () => {
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await window.showDirectoryPicker!({ id: "wt-data", mode: "read" });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) setStatus(message(err), true);
      return;
    }
    if (await openSource({ kind: "handle", handle }, handle.name)) remember(handle);
  });
  $("#reopen").addEventListener("click", async () => {
    if (!saved) return;
    let perm: PermissionState;
    try {
      perm = await saved.requestPermission({ mode: "read" });
    } catch (err) {
      setStatus(message(err), true);
      return;
    }
    if (perm !== "granted") return setStatus(`No read access to ${saved.name}`, true);
    showSaved(false);
    openSource({ kind: "handle", handle: saved }, saved.name);
  });
  $("#forget").addEventListener("click", () => {
    if (!$("#reopen").hidden) setStatus(""); // the access prompt is for the forgotten folder
    remember(null);
  });
  restore();
}

// The files of an install that the simulation reads, with the model packs TANKS/*.grp. A File reads nothing until asked.
const INSTALL_FILES = ["aces.vromfs.bin", "char.vromfs.bin", "lang.vromfs.bin", "warthunder.yup"];
const TANKS = "content/base/res/tanks";
let readSeq = 0; // the newest dropped or picked folder; an older one that is still read is dropped

// Opens the files of a dropped or picked install folder, if no newer folder came while they were read.
async function openFiles(seq: number, files: Map<string, File>, label: string) {
  if (seq !== readSeq) return;
  if (!files.has("aces.vromfs.bin")) {
    return setStatus(`${label} has no aces.vromfs.bin: pick the War Thunder install folder`, true);
  }
  await openSource({ kind: "files", files }, label);
}

async function installFiles(root: FileSystemDirectoryEntry) {
  const files = new Map<string, File>();
  const add = async (path: string, entry: FileSystemEntry) => {
    files.set(path, await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)));
  };
  const child = (path: string, dir: boolean) => new Promise<FileSystemEntry | null>((ok, fail) => {
    const done = (err: DOMException) => (err.name === "NotFoundError" ? ok(null) : fail(err));
    if (dir) root.getDirectory(path, {}, ok, done);
    else root.getFile(path, {}, ok, done);
  });
  for (const path of INSTALL_FILES) {
    const entry = await child(path, false);
    if (entry) await add(path, entry);
  }
  const dir = await child(TANKS, true);
  if (dir) {
    const reader = (dir as FileSystemDirectoryEntry).createReader();
    // readEntries gives one batch per call and an empty batch at the end
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      await Promise.all(batch.filter((e) => e.isFile && e.name.endsWith(".grp")).map((e) => add(`${TANKS}/${e.name}`, e)));
    }
  }
  return files;
}

async function restore() {
  let handle: FileSystemDirectoryHandle | undefined;
  try {
    handle = await store.folder("get");
  } catch (err) {
    return setStatus(`Cannot read the remembered folder: ${message(err)}`, true);
  }
  if (handle === undefined) return;
  let perm: PermissionState;
  try {
    perm = await handle.queryPermission({ mode: "read" });
    if (perm === "granted") await handle.keys().next(); // throws when the folder is gone
  } catch (err) {
    console.warn(`remembered folder dropped: ${message(err)}`);
    return remember(null);
  }
  saved = handle;
  if (perm === "granted") {
    showSaved(false);
    openSource({ kind: "handle", handle }, handle.name);
    return;
  }
  showSaved(true);
  setStatus("The browser asks for read access again.");
}

async function remember(handle: FileSystemDirectoryHandle | null) {
  saved = handle;
  showSaved(false);
  try {
    await (handle ? store.folder("put", handle) : store.folder("delete"));
  } catch (err) {
    setStatus(`Cannot remember the folder: ${message(err)}`, true);
  }
}

function showSaved(prompt: boolean) {
  $("#open").textContent = saved ? "Choose another" : "Open game folder";
  $("#forget").hidden = !saved;
  $("#reopen").hidden = !prompt;
  if (prompt && saved) $("#reopen").textContent = `Reopen ${saved.name}`;
}

async function openSource(src: Source, label: string) {
  if (state.managerDown) {
    startManager();
    setWorkers(Number($<HTMLSelectElement>("#workers").value));
    state.restarts = 0;
    // The new manager loads the shown data first: when src fails, it holds the data of the trees on the page.
    if (state.shown) void openSource(state.shown.src, state.shown.label);
  }
  const open = $<HTMLButtonElement>("#open");
  const id = ++openSeq;
  open.disabled = true;
  setStatus(`Loading ${label}…`);
  const { info, error } = await new Promise<Opened>((resolve) => {
    opens.set(id, resolve);
    tell({ op: "open", id, source: src });
  });
  // The manager runs the opens in order. Only the newest open shows its data, or the held data when it fails.
  if (id !== openSeq) {
    if (info) held = { info, src, label };
    return false;
  }
  open.disabled = false;
  const data = info ? { info, src, label } : held;
  held = null;
  if (data) {
    state.game = new Map(data.info.units.map((u) => [u.id, { ...u, name: nameOf(u) }]));
    state.trees = data.info.trees;
    render();
    fillPicker();
    state.shown = { src: data.src, label: data.label };
    const inTree = [...cards.keys()].filter((id) => state.game.has(id)).length;
    const summary = $("#data-summary");
    summary.textContent = `Game data: ${data.label}, ${data.info.source}${data.info.version ? ` ${data.info.version}` : ""}, ${inTree} vehicles`;
    summary.hidden = false;
    $<HTMLInputElement>(`#model [data-opt="seatChange"]`).placeholder = String(+data.info.seatChange.toFixed(2));
  }
  folderMode();
  if (!info) {
    setStatus(error!, true);
    return false;
  }
  setStatus("");
  return true; // the manager keeps the shooter that the user picked before, if the new data has it
}

// With game data on the page, the status is in the settings. So an error also shows under the header,
// and the cog gets a mark until the user hides the message.
export function setStatus(text: string, error = false) {
  const el = $("#data-status");
  el.textContent = text;
  el.classList.toggle("error", error);
  $("#notice-text").textContent = text;
  showNotice(error && !!state.shown);
}

export function showNotice(on: boolean) {
  $("#notice").hidden = !on;
  $("#cog").classList.toggle("alert", on);
}

// Before the first good open, and while no open has given data, the folder controls stand in the
// middle of the page. Once the page shows game data, they go into the settings.
function folderMode() {
  $(state.shown ? "#folder-slot" : "#start").append($("#folder"));
  $("#start").hidden = !!state.shown;
  $("#folder-away").hidden = !!state.shown;
  $("#open").title = state.shown ? openTip : "";
}
