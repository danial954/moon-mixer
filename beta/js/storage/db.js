// Project persistence in IndexedDB.
//  projects: {id, name, updated, duration, json}  — settings only (small)
//  blobs:    sourceId -> original imported File/Blob (so a project can be reopened)
import { CHANNEL } from '../channel.js';
const DB_NAME = CHANNEL.db, VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => (out = v));
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('aborted'));
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function saveProject(project, duration) {
  const rec = { id: project.id, name: project.name, updated: Date.now(), duration, json: JSON.stringify(project) };
  await tx(['projects'], 'readwrite', (t) => t.objectStore('projects').put(rec));
  return rec;
}

export async function listProjects() {
  const all = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').getAll()));
  return (all || []).map(({ json, ...r }) => {
    let tracks = 0;
    try { tracks = JSON.parse(json).tracks.filter((x) => x.sourceId).length; } catch (_) {}
    return { ...r, tracks };
  }).sort((a, b) => b.updated - a.updated);
}

export async function loadProject(id) {
  const rec = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').get(id)));
  return rec ? JSON.parse(rec.json) : null;
}

export async function putBlob(id, blob) {
  await tx(['blobs'], 'readwrite', (t) => t.objectStore('blobs').put(blob, id));
}
export async function getBlob(id) {
  return tx(['blobs'], 'readonly', (t) => req(t.objectStore('blobs').get(id)));
}
export async function hasBlob(id) {
  const k = await tx(['blobs'], 'readonly', (t) => req(t.objectStore('blobs').getKey(id)));
  return k !== undefined;
}

/** Delete a project and any blobs no other project uses. */
export async function deleteProject(id) {
  const all = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').getAll()));
  const used = new Set();
  let mine = [];
  for (const r of all) {
    const p = JSON.parse(r.json);
    const ids = p.tracks.map((t) => t.sourceId).filter(Boolean);
    if (r.id === id) mine = ids; else ids.forEach((x) => used.add(x));
  }
  await tx(['projects', 'blobs'], 'readwrite', (t) => {
    t.objectStore('projects').delete(id);
    for (const b of mine) if (!used.has(b)) t.objectStore('blobs').delete(b);
  });
}

/** Remove blobs that no saved project references (after replace/remove). */
export async function gcBlobs(keep = new Set()) {
  const all = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').getAll()));
  const used = new Set(keep);
  for (const r of all) JSON.parse(r.json).tracks.forEach((t) => t.sourceId && used.add(t.sourceId));
  const keys = await tx(['blobs'], 'readonly', (t) => req(t.objectStore('blobs').getAllKeys()));
  const dead = keys.filter((k) => !used.has(k));
  if (dead.length) await tx(['blobs'], 'readwrite', (t) => dead.forEach((k) => t.objectStore('blobs').delete(k)));
  return dead.length;
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch (_) { return null; }
}
export async function requestPersist() {
  try { return await navigator.storage.persist(); } catch (_) { return false; }
}
