/* Encrypted static asset & progress sync worker (version 3c68daa59bfc) */
"use strict";

const VAULT_VERSION = "3c68daa59bfc";
const ENC_CACHE = "vault-enc-" + VAULT_VERSION;
const GATE_CACHE = "vault-gate-" + VAULT_VERSION;
const IDB_NAME = "vault_auth_v1";
const IDB_VERSION = 2;
const IDB_STORE = "keys";
const IDB_STATE_STORE = "state";
const IDB_KEY_ID = "master";
const IDB_PAT_ID = "sync_pat";

const ALL_PROGRESS_KEYS = new Set(["practice_cold_v1", "practice_cold_triage_v2", "practice_cold_sessions_v1", "practice_cold_ui_v1", "dsa_java8_compat_v1", "practice_sys_v1", "practice_sd_v1", "sd_mock_sessions_v1", "practice_diff_v1", "practice_repo_v1", "practice_aidev_v1", "practice_reflex_v1", "practice_math_v1", "practice_drafts_v1", "practice_traces_v1", "practice_notes_v1", "practice_sketches_v1", "dsa_cc_done_v1", "dsa_cc_q_v1", "dsa_ed_mastered_v1", "sd_mod_done_v1", "sd_ed_mastered_v1", "cc_lectures_done_v1", "aidev_lectures_done_v1", "dsa_lectures_done_v1", "sd_ch0_sec_done_v1", "progress_set_meta_v1"]);
const SET_STORAGE_KEYS = new Set(["aidev_lectures_done_v1", "cc_lectures_done_v1", "dsa_cc_done_v1", "dsa_cc_q_v1", "dsa_ed_mastered_v1", "dsa_lectures_done_v1", "sd_ch0_sec_done_v1", "sd_ed_mastered_v1", "sd_mod_done_v1"]);
const SET_META_KEY = "progress_set_meta_v1";
const OBJECT_MAP_KEYS = new Set(["practice_cold_sessions_v1", "practice_notes_v1", "practice_sketches_v1"]);
const BOOL_MERGE_FLAGS = new Set(["completed", "design_ok", "diff_ok", "done", "java8_pass", "java_pass", "mastered", "nav_ok", "orient_ok", "passed", "perfect", "prod_ok", "py_pass"]);
const MAX_MERGE_FIELDS = new Set(["attempts", "best_pct", "best_score", "count", "miss", "nudge", "right", "solve_count", "total", "turns_done"]);

const enc = new TextEncoder();
const dec = new TextDecoder();
let cachedKeys = null;
let cachedSyncCfg = null;
let activePullPromise = null;
let activePushPromise = null;
let activeBgLoopPromise = null;
let bgDebounceTimer = null;
let bgFlushRequested = false;

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8"
};

function mimeFor(relPath) {
  const idx = relPath.lastIndexOf(".");
  if (idx === -1) return "application/octet-stream";
  return MIME_MAP[relPath.slice(idx).toLowerCase()] || "application/octet-stream";
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function toHex16(buf) {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function b64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    bin += String.fromCharCode.apply(null, view.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function bytesToB64Url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
      if (!db.objectStoreNames.contains(IDB_STATE_STORE)) {
        db.createObjectStore(IDB_STATE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => { const val = req.result; db.close(); resolve(val === undefined ? null : val); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

async function idbPut(storeName, key, val) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(val, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

async function idbDelete(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

async function readMasterBytes() {
  const val = await idbGet(IDB_STORE, IDB_KEY_ID);
  if (!val) return null;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  return null;
}

async function loadKeys(forceReload) {
  if (cachedKeys && !forceReload) return cachedKeys;
  const raw = await readMasterBytes();
  if (!raw || raw.byteLength !== 32) {
    cachedKeys = null;
    cachedSyncCfg = null;
    return null;
  }
  const aesKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  cachedKeys = { aesKey, hmacKey };
  return cachedKeys;
}

async function clearKeyAndCaches() {
  cachedKeys = null;
  cachedSyncCfg = null;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const stores = [IDB_STORE, IDB_STATE_STORE].filter((s) => db.objectStoreNames.contains(s));
      const tx = db.transaction(stores, "readwrite");
      stores.forEach((s) => tx.objectStore(s).clear());
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch (_) {}
  const names = await caches.keys();
  await Promise.all(names.filter((n) => n.startsWith("vault-enc-")).map((n) => caches.delete(n)));
}

async function computeFileId(hmacKey, relPath) {
  const sig = await crypto.subtle.sign("HMAC", hmacKey, enc.encode("file:" + relPath));
  return toHex16(sig);
}

async function fetchCipherBlob(fileId) {
  const encUrl = new URL("enc/" + fileId + ".bin?v=" + VAULT_VERSION, self.registration.scope).href;
  const cache = await caches.open(ENC_CACHE);
  const hit = await cache.match(encUrl);
  if (hit && hit.ok) {
    return await hit.arrayBuffer();
  }
  const resp = await fetch(encUrl, { cache: "no-store" });
  if (!resp || !resp.ok) {
    return null;
  }
  await cache.put(encUrl, resp.clone());
  return await resp.arrayBuffer();
}

async function decryptBlob(keys, relPath, blobBuf) {
  const view = blobBuf instanceof Uint8Array ? blobBuf : new Uint8Array(blobBuf);
  if (view.byteLength < 29) {
    throw new Error("Truncated ciphertext blob");
  }
  const flag = view[0];
  const iv = view.subarray(1, 13);
  const ct = view.subarray(13);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode("blob:" + relPath) },
    keys.aesKey,
    ct
  );
  if (flag === 1) {
    const ds = new DecompressionStream("gzip");
    const stream = new Blob([plainBuf]).stream().pipeThrough(ds);
    return await new Response(stream).arrayBuffer();
  }
  return plainBuf;
}

async function encryptBlob(keys, relPath, plainBytes) {
  const raw = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
  let body = raw;
  let flag = 0;
  if (typeof CompressionStream !== "undefined") {
    try {
      const cs = new CompressionStream("gzip");
      const gzBuf = await new Response(new Blob([raw]).stream().pipeThrough(cs)).arrayBuffer();
      if (gzBuf.byteLength < raw.byteLength) {
        body = new Uint8Array(gzBuf);
        flag = 1;
      }
    } catch (_) {}
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode("blob:" + relPath) },
      keys.aesKey,
      body
    )
  );
  const out = new Uint8Array(1 + 12 + ct.byteLength);
  out[0] = flag;
  out.set(iv, 1);
  out.set(ct, 13);
  return out;
}

function canonicalJson(val) {
  if (Array.isArray(val)) return "[" + val.map(canonicalJson).join(",") + "]";
  if (val && typeof val === "object") {
    const ks = Object.keys(val).sort();
    return "{" + ks.map((k) => JSON.stringify(k) + ":" + canonicalJson(val[k])).join(",") + "}";
  }
  return JSON.stringify(val);
}

function mergeListUnion(a, b) {
  const out = [];
  const seen = new Set();
  [a, b].forEach((src) => {
    const items = Array.isArray(src)
      ? src
      : (src && typeof src === "object" ? Object.keys(src).filter((k) => src[k]) : []);
    items.forEach((item) => {
      const key = canonicalJson(item);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    });
  });
  return out;
}

function mergeRecord(oldRec, newRec) {
  const oldTs = String((oldRec && (oldRec.updated_at || oldRec.last_ts || oldRec.ts)) || "");
  const newTs = String((newRec && (newRec.updated_at || newRec.last_ts || newRec.ts)) || "");
  const oldClr = String((oldRec && oldRec.cleared_at) || "");
  const newClr = String((newRec && newRec.cleared_at) || "");
  const clearedTs = oldClr >= newClr ? oldClr : newClr;
  if (clearedTs) {
    const oldAfter = Boolean(oldTs && oldTs > clearedTs);
    const newAfter = Boolean(newTs && newTs > clearedTs);
    if (oldAfter && !newAfter) {
      const res = Object.assign({}, oldRec || {});
      delete res.cleared_at;
      return res;
    }
    if (newAfter && !oldAfter) {
      const res = Object.assign({}, newRec || {});
      delete res.cleared_at;
      return res;
    }
    if (!oldAfter && !newAfter) {
      return Object.assign({}, (newClr && newClr >= oldClr) ? (newRec || {}) : (oldRec || {}));
    }
  }
  const newIsNewer = !oldTs || newTs >= oldTs;
  const merged = Object.assign({}, oldRec || {});
  Object.entries(newRec || {}).forEach(([k, nv]) => {
    if (!(k in merged)) { merged[k] = nv; return; }
    const ov = merged[k];
    if (BOOL_MERGE_FLAGS.has(k) && (typeof ov === "boolean" || typeof nv === "boolean")) {
      merged[k] = Boolean(ov) || Boolean(nv);
    } else if (MAX_MERGE_FIELDS.has(k) && typeof ov === "number" && typeof nv === "number") {
      merged[k] = Math.max(ov, nv);
    } else if (Array.isArray(ov) && Array.isArray(nv)) {
      merged[k] = mergeListUnion(ov, nv);
    } else if (ov && typeof ov === "object" && !Array.isArray(ov) && nv && typeof nv === "object" && !Array.isArray(nv)) {
      merged[k] = mergeRecord(ov, nv);
    } else if (newIsNewer) {
      if (typeof ov === "string" && ov && typeof nv === "string" && !nv && !newTs) merged[k] = ov;
      else merged[k] = nv;
    }
  });
  if (clearedTs) delete merged.cleared_at;
  return merged;
}

function mergeObjectMapEntry(oldRec, newRec) {
  const oldTs = String((oldRec && (oldRec.updated_at || oldRec.last_ts || oldRec.ts)) || "");
  const newTs = String((newRec && (newRec.updated_at || newRec.last_ts || newRec.ts)) || "");
  if (newTs > oldTs || (!oldTs && newTs)) return Object.assign({}, newRec);
  if (oldTs > newTs) return Object.assign({}, oldRec);
  const oldTurns = Array.isArray(oldRec && oldRec.turns) ? oldRec.turns.length : 0;
  const newTurns = Array.isArray(newRec && newRec.turns) ? newRec.turns.length : 0;
  if (newTurns !== oldTurns) return Object.assign({}, newTurns > oldTurns ? newRec : oldRec);
  const oldEl = Math.trunc(Number((oldRec && oldRec.elapsed_s) || 0));
  const newEl = Math.trunc(Number((newRec && newRec.elapsed_s) || 0));
  if (newEl !== oldEl) return Object.assign({}, newEl > oldEl ? newRec : oldRec);
  return Object.assign({}, newRec);
}

function filterProgressKeys(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  Object.entries(obj).forEach(([k, v]) => {
    if (ALL_PROGRESS_KEYS.has(k) && v !== null && v !== undefined) out[k] = v;
  });
  return out;
}

function mergeSetMeta(oldMeta, newMeta) {
  const out = {};
  [oldMeta, newMeta].forEach((src) => {
    if (!src || typeof src !== "object" || Array.isArray(src)) return;
    Object.entries(src).forEach(([sk, entries]) => {
      if (!SET_STORAGE_KEYS.has(sk) || !entries || typeof entries !== "object" || Array.isArray(entries)) return;
      if (!out[sk]) out[sk] = {};
      const bucket = out[sk];
      Object.entries(entries).forEach(([itemId, rec]) => {
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) return;
        const sid = String(itemId);
        const norm = { on: Boolean(rec.on), ts: String(rec.ts || "") };
        const prev = bucket[sid];
        if (!prev) {
          bucket[sid] = norm;
        } else if (norm.ts > prev.ts) {
          bucket[sid] = norm;
        } else if (norm.ts === prev.ts) {
          bucket[sid] = { on: Boolean(prev.on || norm.on), ts: prev.ts };
        }
      });
    });
  });
  return out;
}

function applySetMetaToList(arr, metaBucket) {
  const base = mergeListUnion(arr, []);
  if (!metaBucket || typeof metaBucket !== "object" || Array.isArray(metaBucket)) return base;
  const metaKeys = Object.keys(metaBucket);
  if (!metaKeys.length) return base;
  const kept = [];
  const seen = new Set();
  base.forEach((item) => {
    const sid = String(item);
    const rec = metaBucket[sid];
    if (rec && typeof rec === "object" && !Boolean(rec.on)) return;
    const ck = canonicalJson(item);
    if (!seen.has(ck)) {
      seen.add(ck);
      kept.push(item);
    }
  });
  metaKeys.sort().forEach((sid) => {
    const rec = metaBucket[sid];
    if (rec && typeof rec === "object" && Boolean(rec.on)) {
      const ck = canonicalJson(sid);
      if (!seen.has(ck)) {
        seen.add(ck);
        kept.push(sid);
      }
    }
  });
  return kept;
}

function mergeStorageMaps(existing, incoming) {
  const out = Object.assign({}, filterProgressKeys(existing));
  const inc = filterProgressKeys(incoming);
  Object.entries(inc).forEach(([k, nv]) => {
    const ov = out[k];
    if (k === SET_META_KEY) {
      out[SET_META_KEY] = mergeSetMeta(ov, nv);
    } else if (SET_STORAGE_KEYS.has(k) || Array.isArray(ov) || Array.isArray(nv)) {
      out[k] = mergeListUnion(ov || [], nv);
    } else if (OBJECT_MAP_KEYS.has(k) && ov && typeof ov === "object" && !Array.isArray(ov) && nv && typeof nv === "object" && !Array.isArray(nv)) {
      const base = Object.assign({}, ov);
      Object.entries(nv).forEach(([dk, dv]) => {
        if (dk in base && base[dk] && typeof base[dk] === "object" && !Array.isArray(base[dk]) && dv && typeof dv === "object" && !Array.isArray(dv)) {
          base[dk] = mergeObjectMapEntry(base[dk], dv);
        } else if (dv && typeof dv === "object" && !Array.isArray(dv)) {
          base[dk] = Object.assign({}, dv);
        }
      });
      out[k] = base;
    } else if (ov && typeof ov === "object" && !Array.isArray(ov) && nv && typeof nv === "object" && !Array.isArray(nv)) {
      const hasUpdatedAt = ("updated_at" in ov) || ("updated_at" in nv);
      const isFlatObj = !Object.values(ov).some((x) => x && typeof x === "object" && !Array.isArray(x))
        && !Object.values(nv).some((x) => x && typeof x === "object" && !Array.isArray(x));
      if (hasUpdatedAt && isFlatObj) {
        out[k] = mergeRecord(ov, nv);
        return;
      }
      const base = Object.assign({}, ov);
      Object.entries(nv).forEach(([dk, dv]) => {
        if (dk in base && base[dk] && typeof base[dk] === "object" && !Array.isArray(base[dk]) && dv && typeof dv === "object" && !Array.isArray(dv)) {
          base[dk] = mergeRecord(base[dk], dv);
        } else if (dk === "retry_ids" || (dk in base && Array.isArray(base[dk]) && Array.isArray(dv))) {
          base[dk] = mergeListUnion(base[dk] || [], dv);
        } else if (MAX_MERGE_FIELDS.has(dk) && dk in base && typeof base[dk] === "number" && typeof dv === "number") {
          base[dk] = Math.max(base[dk], dv);
        } else if (dk in base && typeof base[dk] === "string" && base[dk] && dv === "") {
          // keep non-empty string
        } else {
          base[dk] = dv;
        }
      });
      out[k] = base;
    } else if (nv !== null && nv !== undefined) {
      out[k] = nv;
    }
  });
  if (Object.prototype.hasOwnProperty.call(out, SET_META_KEY) && out[SET_META_KEY] && typeof out[SET_META_KEY] === "object" && !Array.isArray(out[SET_META_KEY])) {
    const fullMeta = mergeSetMeta(out[SET_META_KEY], {});
    out[SET_META_KEY] = fullMeta;
    Object.entries(fullMeta).forEach(([sk, mb]) => {
      if (SET_STORAGE_KEYS.has(sk)) {
        const reconciled = applySetMetaToList(out[sk] || [], mb);
        if (Object.prototype.hasOwnProperty.call(out, sk) || reconciled.length > 0) {
          out[sk] = reconciled;
        }
      }
    });
  }
  if (
    out.practice_reflex_v1 && typeof out.practice_reflex_v1 === "object" && !Array.isArray(out.practice_reflex_v1)
    && Array.isArray(out.practice_reflex_v1.retry_ids)
    && out.practice_cold_triage_v2 && typeof out.practice_cold_triage_v2 === "object" && !Array.isArray(out.practice_cold_triage_v2)
  ) {
    const triage = out.practice_cold_triage_v2;
    const nextReflex = Object.assign({}, out.practice_reflex_v1);
    nextReflex.retry_ids = out.practice_reflex_v1.retry_ids.filter((rid) => {
      const rec = triage[String(rid)];
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        const st = String(rec.status || "");
        const flagged = Boolean(rec.flagged_for_coding);
        return st === "retry" || (st === "nudge" && !flagged);
      }
      return true;
    });
    out.practice_reflex_v1 = nextReflex;
  }
  return out;
}

async function loadVirtualJson(keys, relPath) {
  const id = await computeFileId(keys.hmacKey, relPath);
  const blob = await fetchCipherBlob(id);
  if (!blob) return null;
  const raw = await decryptBlob(keys, relPath, blob);
  return JSON.parse(dec.decode(raw));
}

async function loadManifest(keys) {
  return loadVirtualJson(keys, "__manifest__");
}

async function loadSyncCfg(keys) {
  if (cachedSyncCfg) return cachedSyncCfg;
  try {
    cachedSyncCfg = (await loadVirtualJson(keys, "__sync_cfg__")) || {};
  } catch (_) {
    cachedSyncCfg = {};
  }
  return cachedSyncCfg;
}

async function resolveWriteToken(cfg) {
  try {
    const localPat = await idbGet(IDB_STORE, IDB_PAT_ID);
    if (typeof localPat === "string" && localPat.trim()) return localPat.trim();
  } catch (_) {}
  if (cfg && typeof cfg.syncPat === "string" && cfg.syncPat.trim()) {
    return cfg.syncPat.trim();
  }
  return "";
}

async function ensureSeedMerged(keys) {
  const saved = (await idbGet(IDB_STATE_STORE, "progress")) || {};
  const seedVer = await idbGet(IDB_STATE_STORE, "seed_version");
  if (seedVer === VAULT_VERSION) {
    return saved;
  }
  let merged = saved;
  try {
    const seedDoc = await loadVirtualJson(keys, "__progress__");
    const seedStorage = seedDoc && seedDoc.storage ? seedDoc.storage : seedDoc;
    if (seedStorage && typeof seedStorage === "object") {
      merged = mergeStorageMaps(saved, seedStorage);
      await idbPut(IDB_STATE_STORE, "progress", merged);
    }
    await idbPut(IDB_STATE_STORE, "seed_version", VAULT_VERSION);
  } catch (_) {}
  return merged;
}

function computeUnsyncedInfo(localStorageMap, baselineStorageMap) {
  const base = filterProgressKeys(baselineStorageMap || {});
  const loc = filterProgressKeys(localStorageMap || {});
  const merged = mergeStorageMaps(base, loc);
  if (canonicalJson(merged) === canonicalJson(base)) {
    return { hasUnsynced: false, unsyncedCount: 0 };
  }
  let count = 0;
  Object.entries(loc).forEach(([k, lv]) => {
    const bv = base[k];
    if (SET_STORAGE_KEYS.has(k) || Array.isArray(lv)) {
      const baseSet = new Set((Array.isArray(bv) ? bv : []).map(canonicalJson));
      (Array.isArray(lv) ? lv : []).forEach((item) => {
        if (!baseSet.has(canonicalJson(item))) count++;
      });
    } else if (lv && typeof lv === "object" && !Array.isArray(lv)) {
      const bObj = (bv && typeof bv === "object" && !Array.isArray(bv)) ? bv : {};
      Object.entries(lv).forEach(([dk, dv]) => {
        if (canonicalJson(merged[k] && merged[k][dk]) !== canonicalJson(bObj[dk])) count++;
      });
    } else if (canonicalJson(lv) !== canonicalJson(bv)) {
      count++;
    }
  });
  return { hasUnsynced: true, unsyncedCount: Math.max(1, count) };
}

async function getUnsyncedStatus(keys, localOverride) {
  const localStorageMap = localOverride || await ensureSeedMerged(keys);
  let baseline = await idbGet(IDB_STATE_STORE, "remote_storage");
  if (!baseline || typeof baseline !== "object") {
    try {
      const seedDoc = await loadVirtualJson(keys, "__progress__");
      baseline = (seedDoc && seedDoc.storage ? seedDoc.storage : seedDoc) || {};
    } catch (_) {
      baseline = {};
    }
  }
  return computeUnsyncedInfo(localStorageMap, baseline);
}

async function pullRemoteState(keys, cfg, force) {
  if (!cfg || !cfg.repo || !cfg.branch || !cfg.path) {
    return ensureSeedMerged(keys);
  }
  const isDirty = Boolean(await idbGet(IDB_STATE_STORE, "dirty_push"));
  const meta = (await idbGet(IDB_STATE_STORE, "remote_meta")) || {};
  const now = Date.now();
  if (!force && !isDirty && meta.lastPullMs && (now - meta.lastPullMs) < 3000) {
    return ensureSeedMerged(keys);
  }
  if (activePullPromise && !force) {
    return activePullPromise;
  }
  const run = (async () => {
    let merged = await ensureSeedMerged(keys);
    const token = await resolveWriteToken(cfg);
    const apiUrl = "https://api.github.com/repos/" + cfg.repo + "/contents/" + cfg.path + "?ref=" + encodeURIComponent(cfg.branch);
    const headers = { "Accept": "application/vnd.github+json" };
    if (token) {
      headers["Authorization"] = "Bearer " + token;
    }
    if (meta.etag && !force) {
      headers["If-None-Match"] = meta.etag;
    }
    let remoteStorage = null;
    try {
      const resp = await fetch(apiUrl, { headers, cache: "no-store" });
      if (resp.status === 304) {
        await idbPut(IDB_STATE_STORE, "remote_meta", Object.assign({}, meta, { lastPullMs: Date.now() }));
        remoteStorage = await idbGet(IDB_STATE_STORE, "remote_storage");
      } else if (resp.ok) {
        const data = await resp.json();
        const nextMeta = {
          sha: data.sha || meta.sha || null,
          etag: resp.headers.get("ETag") || meta.etag || null,
          lastPullMs: Date.now(),
          updatedAt: new Date().toISOString()
        };
        if (data && data.content) {
          const rawBytes = b64ToBytes(data.content);
          const plainBuf = await decryptBlob(keys, "__progress__", rawBytes);
          const remoteDoc = JSON.parse(dec.decode(plainBuf));
          remoteStorage = filterProgressKeys(remoteDoc && remoteDoc.storage ? remoteDoc.storage : remoteDoc);
          await idbPut(IDB_STATE_STORE, "remote_storage", remoteStorage);
          merged = mergeStorageMaps(merged, remoteStorage);
          await idbPut(IDB_STATE_STORE, "progress", merged);
        }
        await idbPut(IDB_STATE_STORE, "remote_meta", nextMeta);
      } else if (resp.status === 403 || resp.status === 429) {
        const rawUrl = "https://raw.githubusercontent.com/" + cfg.repo + "/" + cfg.branch + "/" + cfg.path + "?t=" + Date.now();
        const rawResp = await fetch(rawUrl, { cache: "no-store" });
        if (rawResp.ok) {
          const plainBuf = await decryptBlob(keys, "__progress__", new Uint8Array(await rawResp.arrayBuffer()));
          const remoteDoc = JSON.parse(dec.decode(plainBuf));
          remoteStorage = filterProgressKeys(remoteDoc && remoteDoc.storage ? remoteDoc.storage : remoteDoc);
          await idbPut(IDB_STATE_STORE, "remote_storage", remoteStorage);
          merged = mergeStorageMaps(merged, remoteStorage);
          await idbPut(IDB_STATE_STORE, "progress", merged);
          await idbPut(IDB_STATE_STORE, "remote_meta", Object.assign({}, meta, { lastPullMs: Date.now(), updatedAt: new Date().toISOString() }));
        }
      }
    } catch (_) {}
    const dirtyNow = Boolean(await idbGet(IDB_STATE_STORE, "dirty_push"));
    if (token && (dirtyNow || (remoteStorage && computeUnsyncedInfo(merged, remoteStorage).hasUnsynced))) {
      try {
        const pushed = await pushRemoteState(keys, cfg, token);
        if (pushed) {
          await idbPut(IDB_STATE_STORE, "dirty_push", false);
        }
        merged = await ensureSeedMerged(keys);
      } catch (_) {}
    }
    return merged;
  })();
  activePullPromise = run;
  try {
    return await run;
  } finally {
    if (activePullPromise === run) activePullPromise = null;
  }
}

function scheduleBackgroundPush(keys, cfg, token, immediate) {
  if (immediate) bgFlushRequested = true;
  if (activeBgLoopPromise) return activeBgLoopPromise;
  const run = (async () => {
    try {
      if (!bgFlushRequested) {
        await new Promise((resolve) => {
          bgDebounceTimer = setTimeout(() => {
            bgDebounceTimer = null;
            resolve();
          }, 450);
        });
      }
      bgFlushRequested = false;
      let lastOk = true;
      for (let iter = 0; iter < 3; iter++) {
        const dirty = Boolean(await idbGet(IDB_STATE_STORE, "dirty_push"));
        if (!dirty) break;
        await idbPut(IDB_STATE_STORE, "dirty_push", false);
        const ok = await pushRemoteState(keys, cfg, token);
        lastOk = ok;
        if (!ok) {
          await idbPut(IDB_STATE_STORE, "dirty_push", true);
          break;
        }
        const dirtiedAgain = Boolean(await idbGet(IDB_STATE_STORE, "dirty_push"));
        if (!dirtiedAgain) break;
      }
      await broadcast({
        type: "VAULT_SYNC_STATE",
        ok: lastOk,
        has_write_token: true,
        has_unsynced_local: !lastOk,
        unsynced_count: 0,
        updated_at: new Date().toISOString()
      });
    } finally {
      activeBgLoopPromise = null;
      bgFlushRequested = false;
    }
  })();
  activeBgLoopPromise = run;
  return run;
}

async function pushRemoteState(keys, cfg, token) {
  if (!token || !cfg || !cfg.repo || !cfg.branch || !cfg.path) return false;
  if (activePushPromise) {
    await activePushPromise.catch(() => {});
  }
  const run = (async () => {
    const apiUrl = "https://api.github.com/repos/" + cfg.repo + "/contents/" + cfg.path;
    const refUrl = apiUrl + "?ref=" + encodeURIComponent(cfg.branch);
    const baseHeaders = {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + token
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      let remoteSha = null;
      let remoteStorage = {};
      try {
        const g = await fetch(refUrl, { headers: baseHeaders, cache: "no-store" });
        if (g.ok) {
          const gd = await g.json();
          remoteSha = gd.sha || null;
          if (gd.content) {
            const plainBuf = await decryptBlob(keys, "__progress__", b64ToBytes(gd.content));
            const rdoc = JSON.parse(dec.decode(plainBuf));
            remoteStorage = filterProgressKeys(rdoc && rdoc.storage ? rdoc.storage : rdoc);
          }
        }
      } catch (_) {
        return false;
      }
      const localStorage = await ensureSeedMerged(keys);
      const merged = mergeStorageMaps(localStorage, remoteStorage);
      await idbPut(IDB_STATE_STORE, "progress", merged);
      if (remoteSha && canonicalJson(remoteStorage) === canonicalJson(merged)) {
        await idbPut(IDB_STATE_STORE, "remote_storage", merged);
        return true;
      }
      const payloadDoc = { version: 1, updated_at: new Date().toISOString(), storage: merged };
      const encBytes = await encryptBlob(keys, "__progress__", enc.encode(JSON.stringify(payloadDoc)));
      const putBody = {
        message: "Sync encrypted state",
        branch: cfg.branch,
        content: bytesToB64(encBytes)
      };
      if (remoteSha) putBody.sha = remoteSha;
      const p = await fetch(apiUrl, {
        method: "PUT",
        headers: Object.assign({ "Content-Type": "application/json" }, baseHeaders),
        body: JSON.stringify(putBody)
      });
      if (p.ok) {
        const pd = await p.json().catch(() => ({}));
        await idbPut(IDB_STATE_STORE, "remote_storage", merged);
        await idbPut(IDB_STATE_STORE, "remote_meta", {
          sha: (pd.content && pd.content.sha) || remoteSha,
          etag: null,
          lastPullMs: Date.now(),
          updatedAt: payloadDoc.updated_at
        });
        return true;
      }
      if (p.status !== 409 && p.status !== 422) return false;
    }
    return false;
  })();
  activePushPromise = run;
  try {
    return await run;
  } finally {
    if (activePushPromise === run) activePushPromise = null;
  }
}

async function broadcast(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const c of clients) {
    try { c.postMessage(msg); } catch (_) {}
  }
}

async function countCachedHtml(keys) {
  const manifest = await loadManifest(keys);
  if (!manifest) return { cachedHtml: 0, totalHtml: 0 };
  const cache = await caches.open(ENC_CACHE);
  let cachedHtml = 0;
  for (const id of manifest.htmlIds) {
    const encUrl = new URL("enc/" + id + ".bin?v=" + VAULT_VERSION, self.registration.scope).href;
    const hit = await cache.match(encUrl);
    if (hit) cachedHtml++;
  }
  return { cachedHtml, totalHtml: manifest.htmlIds.length };
}

async function precacheAll(keys) {
  const manifest = await loadManifest(keys);
  if (!manifest) return;
  const cache = await caches.open(ENC_CACHE);
  const total = manifest.allIds.length;
  let done = 0;
  const batchSize = 12;
  for (let i = 0; i < total; i += batchSize) {
    const batch = manifest.allIds.slice(i, i + batchSize);
    await Promise.all(batch.map(async (id) => {
      try {
        const encUrl = new URL("enc/" + id + ".bin?v=" + VAULT_VERSION, self.registration.scope).href;
        const existing = await cache.match(encUrl);
        if (!existing) {
          const resp = await fetch(encUrl, { cache: "no-store" });
          if (resp && resp.ok) {
            await cache.put(encUrl, resp.clone());
          }
        }
      } catch (_) {}
      done++;
    }));
    await broadcast({ type: "PRECACHE_PROGRESS", done, total });
  }
  const st = await countCachedHtml(keys);
  await broadcast({ type: "PRECACHE_DONE", done, total, cachedHtml: st.cachedHtml, totalHtml: st.totalHtml });
}

async function gateResponse() {
  const gateUrl = new URL("index.html?__gate=1", self.registration.scope).href;
  const cache = await caches.open(GATE_CACHE);
  let resp = await cache.match(gateUrl);
  if (!resp) {
    resp = await fetch(gateUrl, { cache: "no-cache" });
    if (resp && resp.ok) {
      cache.put(gateUrl, resp.clone()).catch(() => {});
    }
  }
  const html = await resp.text();
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

self.addEventListener("install", (event) => {
  const gateUrl = new URL("index.html?__gate=1", self.registration.scope).href;
  event.waitUntil(
    caches.open(GATE_CACHE)
      .then((cache) => cache.add(new Request(gateUrl, { cache: "no-cache" })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names
          .filter((n) => (
            (n.startsWith("vault-enc-") && n !== ENC_CACHE) ||
            (n.startsWith("vault-gate-") && n !== GATE_CACHE) ||
            n.startsWith("practice-pwa-")
          ))
          .map((n) => caches.delete(n))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "VAULT_PING") {
    event.waitUntil(
      loadKeys(true)
        .then((keys) => {
          const msg = { ok: true, hasKey: Boolean(keys) };
          if (event.ports && event.ports[0]) event.ports[0].postMessage(msg);
        })
        .catch(() => {
          if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: false, hasKey: false });
        })
    );
  } else if (data.type === "VAULT_LOCK") {
    event.waitUntil(clearKeyAndCaches());
  } else if (data.type === "PRECACHE_ALL") {
    event.waitUntil(loadKeys(false).then((keys) => keys ? precacheAll(keys) : undefined));
  } else if (data.type === "CACHE_STATUS") {
    event.waitUntil(
      loadKeys(false).then(async (keys) => {
        const st = keys ? await countCachedHtml(keys) : { cachedHtml: 0, totalHtml: 0 };
        const msg = { type: "CACHE_STATUS_RESULT", cachedHtml: st.cachedHtml, totalHtml: st.totalHtml };
        if (event.source && event.source.postMessage) {
          try { event.source.postMessage(msg); return; } catch (_) {}
        }
        return broadcast(msg);
      })
    );
  }
});

async function handleVaultApi(req, url, relPath, onBgTask) {
  const keys = await loadKeys(false);
  if (!keys) {
    return jsonResponse({ ok: false, error: "Locked" }, 401);
  }
  const cfg = await loadSyncCfg(keys);
  const token = await resolveWriteToken(cfg);
  const lanBounceUrl = (cfg && cfg.lanIp && cfg.lanPort) ? ("http://" + cfg.lanIp + ":" + cfg.lanPort + "/api/sync-bounce") : "";

  if (relPath === "api/health" && req.method === "GET") {
    const meta = (await idbGet(IDB_STATE_STORE, "remote_meta")) || {};
    const unsynced = await getUnsyncedStatus(keys);
    return jsonResponse({
      ok: true,
      is_loopback: false,
      vault_sync: true,
      has_write_token: Boolean(token),
      has_unsynced_local: token ? false : unsynced.hasUnsynced,
      unsynced_count: token ? 0 : unsynced.unsyncedCount,
      last_remote_sync: meta.updatedAt || null,
      lan_bounce_url: lanBounceUrl
    });
  }

  if (relPath === "api/progress" && req.method === "GET") {
    const force = url.searchParams.get("force") === "1";
    const base = await ensureSeedMerged(keys);
    const pulled = await Promise.race([
      pullRemoteState(keys, cfg, force),
      new Promise((resolve) => setTimeout(() => resolve(null), force ? 6000 : 2500))
    ]);
    const storage = pulled || base;
    const meta = (await idbGet(IDB_STATE_STORE, "remote_meta")) || {};
    const unsynced = await getUnsyncedStatus(keys, storage);
    return jsonResponse({
      version: 1,
      updated_at: meta.updatedAt || null,
      storage,
      has_write_token: Boolean(token),
      has_unsynced_local: token ? false : unsynced.hasUnsynced,
      unsynced_count: token ? 0 : unsynced.unsyncedCount,
      remote_sha: meta.sha || null
    });
  }

  if (relPath === "api/progress" && req.method === "POST") {
    let body = {};
    try { body = await req.json(); } catch (_) {}
    const incoming = body && typeof body.storage === "object" ? body.storage : body;
    const cur = await ensureSeedMerged(keys);
    const merged = mergeStorageMaps(cur, incoming || {});
    await idbPut(IDB_STATE_STORE, "progress", merged);
    if (token) {
      await idbPut(IDB_STATE_STORE, "dirty_push", true);
      const flush = url.searchParams.get("flush") === "1";
      const bgTask = scheduleBackgroundPush(keys, cfg, token, flush);
      if (typeof onBgTask === "function") onBgTask(bgTask);
      return jsonResponse({
        ok: true,
        synced_remote: false,
        push_queued: true,
        has_write_token: true,
        has_unsynced_local: false,
        unsynced_count: 0,
        storage: merged
      });
    }
    const unsynced = await getUnsyncedStatus(keys, merged);
    return jsonResponse({
      ok: true,
      synced_remote: false,
      push_queued: false,
      has_write_token: false,
      has_unsynced_local: unsynced.hasUnsynced,
      unsynced_count: unsynced.unsyncedCount,
      storage: merged
    });
  }

  if (relPath === "api/vault-sync-config" && req.method === "POST") {
    let body = {};
    try { body = await req.json(); } catch (_) {}
    const pat = String(body.sync_pat || "").trim();
    if (!pat) {
      await idbDelete(IDB_STORE, IDB_PAT_ID);
      return jsonResponse({ ok: true, has_write_token: false });
    }
    try {
      const chk = await fetch("https://api.github.com/repos/" + cfg.repo, {
        headers: { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + pat },
        cache: "no-store"
      });
      if (!chk.ok) {
        return jsonResponse({ ok: false, error: "Token rejected by GitHub (HTTP " + chk.status + ")." }, 400);
      }
      const rinfo = await chk.json();
      if (!rinfo || !rinfo.permissions || !rinfo.permissions.push) {
        return jsonResponse({ ok: false, error: "Token lacks Contents Read and write permission on " + cfg.repo + "." }, 400);
      }
    } catch (err) {
      return jsonResponse({ ok: false, error: "Network error checking token: " + String(err) }, 400);
    }
    await idbPut(IDB_STORE, IDB_PAT_ID, pat);
    await pullRemoteState(keys, cfg, true);
    const pushed = await pushRemoteState(keys, cfg, pat);
    const merged = await ensureSeedMerged(keys);
    return jsonResponse({ ok: true, has_write_token: true, synced_remote: pushed, storage: merged });
  }

  if (relPath === "api/vault-encrypted-export" && req.method === "GET") {
    const merged = await ensureSeedMerged(keys);
    const payloadDoc = { version: 1, updated_at: new Date().toISOString(), storage: merged };
    const encBytes = await encryptBlob(keys, "__progress__", enc.encode(JSON.stringify(payloadDoc)));
    return jsonResponse({
      ok: true,
      enc_b64url: bytesToB64Url(encBytes),
      lan_bounce_url: lanBounceUrl
    });
  }

  return jsonResponse({ ok: false, error: "Unknown endpoint" }, 404);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;

  let relPath = "";
  try {
    relPath = decodeURIComponent(url.pathname.slice(scopePath.length));
  } catch (_) {
    return;
  }

  if (relPath.startsWith("api/")) {
    event.respondWith(handleVaultApi(req, url, relPath, (p) => event.waitUntil(p)));
    return;
  }

  if (req.method !== "GET") return;

  if (url.searchParams.get("lock") === "1") {
    event.respondWith((async () => {
      await clearKeyAndCaches();
      return Response.redirect(scopePath + "?locked=1&__gate=1", 302);
    })());
    return;
  }

  if (
    relPath === "sw.js" ||
    relPath === "robots.txt" ||
    relPath === ".nojekyll" ||
    relPath.startsWith("enc/") ||
    url.searchParams.get("__gate") === "1"
  ) {
    return;
  }

  event.respondWith((async () => {
    const keys = await loadKeys(false);
    if (!keys) {
      return gateResponse();
    }
    if (relPath === "" || relPath === "index.html") {
      const target = new URL("practice-suite.html" + url.search, self.registration.scope).href;
      return Response.redirect(target, 302);
    }
    try {
      const fileId = await computeFileId(keys.hmacKey, relPath);
      const blob = await fetchCipherBlob(fileId);
      if (!blob) {
        return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const plain = await decryptBlob(keys, relPath, blob);
      return new Response(plain, {
        status: 200,
        headers: {
          "Content-Type": mimeFor(relPath),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        }
      });
    } catch (_) {
      cachedKeys = null;
      return gateResponse();
    }
  })());
});
