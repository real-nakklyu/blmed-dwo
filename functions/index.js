const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

function text(value){
  return String(value || "").trim();
}

function digits(value){
  return text(value).replace(/\D/g, "");
}

function savedAtMillis(record){
  if(typeof record?.savedAtMs === "number") return record.savedAtMs;
  if(typeof record?.savedAtMs === "string") return Number(record.savedAtMs) || 0;
  if(typeof record?.savedAt?.toMillis === "function") return record.savedAt.toMillis();
  return Number(record?.savedAt || 0) || 0;
}

function monthKeyFromMillis(value){
  const millis = Number(value) || 0;
  if(!millis) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(new Date(millis));
  const year = parts.find(part => part.type === "year")?.value || "";
  const month = parts.find(part => part.type === "month")?.value || "";
  return year && month ? `${year}-${month}` : "";
}

function monthKeyFromRecord(record){
  return monthKeyFromMillis(savedAtMillis(record));
}

function patientKey(record){
  const fields = record?.state?.fields || {};
  const form = record?.state?.form || record?.form || "";
  const oxygen = form === "oxygen";
  const read = id => text(fields[id]);
  const name = oxygen ? read("oxy-pat-name") : (read("patient_name") || text(record?.patientName));
  const dob = oxygen ? read("oxy-dob") : (read("dob") || text(record?.patientDob));
  const phone = oxygen ? (read("oxy-phone") || read("oxy-mobile")) : read("phone");
  const insuranceId = oxygen ? "" : read("insurance_id");
  const key = [name.toLowerCase().replace(/\s+/g, " "), digits(dob), insuranceId.toLowerCase(), digits(phone)]
    .filter(Boolean)
    .join("|");
  return key || text(record?.id);
}

function displayName(profile){
  return text(profile?.accountName) ||
    [text(profile?.firstName), text(profile?.lastName)].filter(Boolean).join(" ").trim() ||
    text(profile?.email) ||
    "Staff member";
}

async function calculateStats(userId){
  const snap = await db.collection("users").doc(userId).collection("records").get();
  const patients = new Set();
  const monthly = {};
  let lastSavedAtMs = 0;
  snap.forEach(doc => {
    const record = { id: doc.id, ...doc.data() };
    const key = patientKey(record);
    if(key) patients.add(key);
    const savedAtMs = savedAtMillis(record);
    lastSavedAtMs = Math.max(lastSavedAtMs, savedAtMs);
    const month = monthKeyFromMillis(savedAtMs);
    if(month){
      if(!monthly[month]) monthly[month] = { recordCount: 0, patientKeys: new Set(), lastSavedAtMs: 0 };
      monthly[month].recordCount += 1;
      if(key) monthly[month].patientKeys.add(key);
      monthly[month].lastSavedAtMs = Math.max(monthly[month].lastSavedAtMs, savedAtMs);
    }
  });
  Object.values(monthly).forEach(item => {
    item.patientCount = item.patientKeys.size;
    delete item.patientKeys;
  });
  return {
    recordCount: snap.size,
    patientCount: patients.size,
    lastSavedAtMs,
    monthly
  };
}

async function rebuildUserLeaderboard(userId, affectedMonths = []){
  const userRef = db.collection("users").doc(userId);
  const userSnap = await userRef.get();
  if(!userSnap.exists) return false;
  const profile = userSnap.data() || {};
  const stats = await calculateStats(userId);
  const totals = {
    recordCount: stats.recordCount,
    patientCount: stats.patientCount,
    lastSavedAtMs: stats.lastSavedAtMs
  };
  const aggregate = {
    displayName: displayName(profile),
    email: text(profile.email),
    ...totals,
    updatedAt: FieldValue.serverTimestamp()
  };
  const batch = db.batch();
  batch.set(db.collection("leaderboard").doc(userId), aggregate, { merge: true });
  batch.set(userRef, { ...totals, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  const months = new Set([...Object.keys(stats.monthly), ...affectedMonths.filter(Boolean)]);
  months.forEach(month => {
    const monthlyStats = stats.monthly[month] || { recordCount: 0, patientCount: 0, lastSavedAtMs: 0 };
    batch.set(db.collection("leaderboardMonths").doc(month).collection("users").doc(userId), {
      displayName: aggregate.displayName,
      email: aggregate.email,
      ...monthlyStats,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
  await batch.commit();
  return true;
}

exports.syncLeaderboardOnRecordWrite = onDocumentWritten("users/{userId}/records/{recordId}", async event => {
  const before = event.data?.before?.data() || {};
  const after = event.data?.after?.data() || {};
  await rebuildUserLeaderboard(event.params.userId, [monthKeyFromRecord(before), monthKeyFromRecord(after)]);
});

// The endpoint must accept browser callable requests at the Cloud Run layer;
// Firebase Auth is still required by the check below before any rebuild runs.
exports.rebuildLeaderboard = onCall({ invoker: "public" }, async request => {
  if(!request.auth?.uid) throw new HttpsError("unauthenticated", "Sign in to rebuild the office leaderboard.");
  const users = await db.collection("users").get();
  let rebuilt = 0;
  for(const user of users.docs){
    if(await rebuildUserLeaderboard(user.id)) rebuilt += 1;
  }
  return { rebuilt };
});
