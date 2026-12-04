// ─────────────────────────────────────────────────────────────
// utils/mode.js — 일반/하드 모드와 "다음 주 월요일부터 일반" 예약 (12/4, POINTS_API.md §12)
//
// 하드 모드가 까다로우면 일반으로 돌리면 되니 하드 모드가 의미가 없었다. 그래서
//   일반 → 하드   바로
//   하드 → 일반   예약만. 다음 주 월요일 00:00 KST 부터 일반. 그 전에 하드를 다시 고르면 예약 취소
// 저장: users/{uid}  appMode("normal"|"hard") · appModeAt · pendingMode("normal"|null) · pendingModeAt(ms|null)
// 예약 적용은 **읽을 때** 한다 (/sync · /mode · /mode/reserve). 크론이 밀려도 틀리지 않는다 — 그룹 한도와 같은 방식.
// ─────────────────────────────────────────────────────────────

const { db } = require("./firebase");
const { nextMondayKST } = require("./week");

const userRef = (uid) => db.collection("users").doc(uid);
const valid = (m) => (m === "normal" || m === "hard" ? m : null);

// 사용자 문서 내용 → 지금 모드. 예약 시각이 지났으면 적용한 값과 due: true
function resolve(d, now) {
  let appMode = valid(d && d.appMode);
  let pendingMode = d && d.pendingMode === "normal" ? "normal" : null;
  let pendingModeAt = pendingMode && typeof d.pendingModeAt === "number" ? d.pendingModeAt : null;
  if (pendingMode && pendingModeAt === null) pendingMode = null; // 시각 없는 예약은 없는 것으로
  let due = false;
  if (pendingMode && pendingModeAt <= now) {
    appMode = pendingMode;
    pendingMode = null;
    pendingModeAt = null;
    due = true;
  }
  return { appMode, pendingMode, pendingModeAt, due };
}

// 지금 모드를 읽는다. 예약 시각이 지났으면 여기서 적용해 저장한다
async function readMode(userId, now = Date.now()) {
  const snap = await userRef(userId).get();
  const d = snap.exists ? snap.data() : {};
  const m = resolve(d, now);
  if (m.due) {
    await userRef(userId).set({ appMode: m.appMode, appModeAt: now, pendingMode: null, pendingModeAt: null }, { merge: true });
  }
  return { appMode: m.appMode, pendingMode: m.pendingMode, pendingModeAt: m.pendingModeAt, applied: m.due };
}

// 모드 바꾸기 요청. reserveOnly = /mode/reserve 로 온 요청
//   반환 { appMode, pendingMode, pendingModeAt, action: "hard" | "normal" | "reserved" | "none" }
async function changeMode(userId, mode, now = Date.now()) {
  return db.runTransaction(async (tx) => {
    const ref = userRef(userId);
    const snap = await tx.get(ref);
    const cur = resolve(snap.exists ? snap.data() : {}, now);

    if (mode === "hard") {
      // 바로 하드 + 걸려 있던 예약 취소
      tx.set(ref, { appMode: "hard", appModeAt: now, pendingMode: null, pendingModeAt: null }, { merge: true });
      return { appMode: "hard", pendingMode: null, pendingModeAt: null, action: "hard" };
    }
    // mode === "normal"
    if (cur.appMode === "hard") {
      // 바로 바꾸지 않고 예약. 이미 예약돼 있으면 그 시각 그대로
      const at = cur.pendingMode ? cur.pendingModeAt : nextMondayKST(now);
      tx.set(ref, { appMode: "hard", pendingMode: "normal", pendingModeAt: at }, { merge: true });
      return { appMode: "hard", pendingMode: "normal", pendingModeAt: at, action: cur.pendingMode ? "none" : "reserved" };
    }
    // 지금 일반(또는 저장된 적 없음) — 일반으로 저장. 예약 시각이 방금 지난 경우도 여기서 정리된다
    const changed = cur.due || !snap.exists || snap.data().appMode !== "normal";
    if (changed) tx.set(ref, { appMode: "normal", appModeAt: now, pendingMode: null, pendingModeAt: null }, { merge: true });
    return { appMode: "normal", pendingMode: null, pendingModeAt: null, action: changed ? "normal" : "none" };
  });
}

module.exports = { resolve, readMode, changeMode };
