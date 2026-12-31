import type { QuizSession } from "../types/quiz";
import { isAcceptedCompletion } from "./quizAnswerEdits";

type Row = {
  owner: string;
  id: string;
  pending?: QuizSession;
  canonical?: QuizSession;
};
type Snapshot = { owner: string; id: string; digest: string; value: string };

const DB_NAME = "anatomy-confidence-completion-journal";
const ROWS = "sessions";
const ARCHIVE = "snapshots";

function openJournal(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("INDEXEDDB_UNAVAILABLE"));
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const rows = db.createObjectStore(ROWS, { keyPath: ["owner", "id"] });
      rows.createIndex("owner", "owner");
      db.createObjectStore(ARCHIVE, { keyPath: ["owner", "id", "digest"] });
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("INDEXEDDB_BLOCKED"));
    request.onsuccess = () => resolve(request.result);
  });
}
function verifyOwner(owner: string, session: QuizSession) {
  if (!owner || owner === "guest" || !session.id.startsWith(`user-${owner}:`)) {
    throw new Error("COMPLETION_SCOPE_MISMATCH");
  }
}
async function snapshot(owner: string, id: string, value: string): Promise<Snapshot> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return { owner, id, value, digest: Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, "0")).join("") };
}

// Snapshot plus pending/canonical decision are committed in the same IDB transaction.
// Terminal rows are monotonic even when old tabs receive a delayed active response.
export async function writeCompletionJournal(
  owner: string,
  proposed: QuizSession,
  canonical: QuizSession | undefined,
  merge: (a: QuizSession, b: QuizSession) => QuizSession
): Promise<Row> {
  verifyOwner(owner, proposed);
  if (canonical) {
    verifyOwner(owner, canonical);
    if (canonical.id !== proposed.id) throw new Error("COMPLETION_SCOPE_MISMATCH");
  }
  const evidence = [await snapshot(owner, proposed.id, JSON.stringify(proposed))];
  if (canonical) evidence.push(await snapshot(owner, proposed.id, JSON.stringify(canonical)));
  const db = await openJournal();
  try {
    return await new Promise<Row>((resolve, reject) => {
      const tx = db.transaction([ROWS, ARCHIVE], "readwrite");
      const rows = tx.objectStore(ROWS);
      const archive = tx.objectStore(ARCHIVE);
      const req = rows.get([owner, proposed.id]);
      let next: Row;
      let failure: unknown;
      req.onsuccess = () => {
        try {
          const old = req.result as Row | undefined;
          next = { owner, id: proposed.id, ...old };
          if (old?.canonical && isAcceptedCompletion(old.canonical)) {
            next.canonical = old.canonical;
            delete next.pending;
          } else if (canonical && isAcceptedCompletion(canonical)) {
            next.canonical = canonical;
            delete next.pending;
          } else if (canonical) {
            // A server conflict is not completion; retain both original snapshots.
            next.canonical = canonical;
            delete next.pending;
          } else {
            next.pending = old?.pending ? merge(proposed, old.pending) : proposed;
            delete next.canonical;
          }
          for (const item of evidence) archive.put(item);
          rows.put(next);
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve(next);
      tx.onabort = tx.onerror = () => reject(failure ?? tx.error ?? new Error("COMPLETION_JOURNAL_FAILED"));
    });
  } finally { db.close(); }
}
export async function readCompletionJournal(owner: string): Promise<Row[]> {
  if (!owner || owner === "guest") return [];
  const db = await openJournal();
  try {
    return await new Promise<Row[]>((resolve, reject) => {
      const tx = db.transaction(ROWS, "readonly");
      const req = tx.objectStore(ROWS).index("owner").getAll(owner);
      req.onsuccess = () => resolve(req.result as Row[]);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
}

// Legacy reconciliation archives contain both original and server snapshots.
// Move exact bytes only after commit and independent readback.
export async function archiveLegacyCompletionBytes(owner: string, key: string, value: string): Promise<boolean> {
  const item = await snapshot(owner, "legacy:" + key, value);
  const db = await openJournal();
  try {
    await new Promise<void>((resolve,reject) => {
      const tx=db.transaction(ARCHIVE,"readwrite");
      tx.objectStore(ARCHIVE).put(item);
      tx.oncomplete=()=>resolve();
      tx.onabort=tx.onerror=()=>reject(tx.error);
    });
    return await new Promise<boolean>((resolve,reject) => {
      const tx=db.transaction(ARCHIVE,"readonly");
      const req=tx.objectStore(ARCHIVE).get([item.owner,item.id,item.digest]);
      req.onsuccess=()=>resolve(req.result?.value===value);
      req.onerror=()=>reject(req.error);
    });
  } finally { db.close(); }
}
