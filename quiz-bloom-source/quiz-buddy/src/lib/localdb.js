import { openDB } from "idb";

const dbPromise = openDB("quiz-bloom-v1", 1, {
  upgrade(db) {
    if (!db.objectStoreNames.contains("quizzes")) db.createObjectStore("quizzes", { keyPath: "id" });
    if (!db.objectStoreNames.contains("attempts")) db.createObjectStore("attempts", { keyPath: "id" });
  }
});

export async function cacheQuiz(quiz) {
  const db = await dbPromise;
  await db.put("quizzes", { ...quiz, offlineSaved: true });
}
export async function getCachedQuizzes() {
  const db = await dbPromise;
  return db.getAll("quizzes");
}
export async function removeCachedQuiz(id) {
  const db = await dbPromise;
  await db.delete("quizzes", id);
}
export async function saveLocalAttempt(attempt) {
  const db = await dbPromise;
  await db.put("attempts", { ...attempt, synced: false });
}
export async function getPendingAttempts() {
  const db = await dbPromise;
  return (await db.getAll("attempts")).filter(a => !a.synced);
}
export async function markAttemptSynced(id) {
  const db = await dbPromise;
  const attempt = await db.get("attempts", id);
  if (attempt) await db.put("attempts", { ...attempt, synced: true });
}
export async function getLocalAttempts() {
  const db = await dbPromise;
  return db.getAll("attempts");
}
