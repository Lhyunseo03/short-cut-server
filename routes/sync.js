// ─────────────────────────────────────────────────────────────
// routes/sync.js — 다중 기기 동기화 (제안서 D3 / D4 / D6)
//
// 앱이 "지금 진짜 카운트가 몇이야?" 라고 묻는 창구.
// 1학기엔 앱이 서버에 올리기만 했는데(POST /userlogs), 기기가 2대가 되면
// 진짜 합계는 어느 기기도 모르고 서버만 안다. 그 값을 돌려주는 게 여기.
// ─────────────────────────────────────────────────────────────

const express = require("express");
const { db } = require("../utils/firebase");
const logger = require("../utils/logger");
const { verifyToken } = require("../middleware/auth");
const { sendDataToOtherDevices } = require("../utils/fcm");
const { toKSTDateString, startOfKSTDay } = require("../utils/time");
// 시간당 마일스톤 유효 기간 — intervention.js 와 같은 값을 써야 하므로 가져다 쓴다
const { HOURLY_TTL_MS } = require("./intervention");
// [6주차] 닉네임 · 한도(예약 포함)도 /sync 로 같이 내려준다
const { normalizeNickname } = require("../utils/nickname");
const { readLimits } = require("../utils/limits");
const presence = require("../utils/presence");
const modeUtil = require("../utils/mode"); // [12/4] 모드 예약 (POINTS_API.md §12)
const {
  isValidDeviceId,
  countActiveDevices,
  devicesRef,
} = require("./devices");
//        ↑ devices.js 에서 내보낸 것을 재사용 (검증 규칙을 한 곳에만 둔다)

const router = express.Router();
const ONE_HOUR_MS = 60 * 60 * 1000; // 시간당 슬라이딩 윈도우 길이

// ═════════════════════════════════════════════════════════════
// 카운트 계산 — 오늘 합계 + 다른 기기 최근 1시간
// ═════════════════════════════════════════════════════════════
// 두 값을 따로 쿼리하면 Firestore 읽기가 2배. 같은 userLogs 를 보는 거라
// 한 번만 읽고 메모리에서 나눈다.
async function computeCounts(userId, deviceId, now) {
  const dateKST = toKSTDateString(now); // 예: "2026-09-20"
  const dayStart = startOfKSTDay(dateKST); // 그날 00:00:00 KST 의 ms
  const hourStart = now - ONE_HOUR_MS; // 지금으로부터 1시간 전

  // 어디서부터 읽을까?
  // 보통은 dayStart 가 더 이르다(낮 시간대). 그런데 자정 직후(예: 00:30)엔
  // hourStart(어제 23:30)가 더 이르다. dayStart 부터만 읽으면 어제 23:30~24:00 로그가
  // 빠져서 "최근 1시간" 이 틀어진다. 그래서 둘 중 이른 쪽부터 읽는다.
  const from = Math.min(dayStart, hourStart);

  const snap = await db
    .collection("userLogs")
    .where("userId", "==", userId) // 내 로그만
    .where("timestamp", ">=", from) // 인덱스 (userId, timestamp) 사용 — 이미 등록돼 있음
    .get();
  // ※ deviceId 로는 쿼리에서 거르지 않는다.
  //    Firestore 의 != 는 복합 인덱스를 새로 만들어야 하고 제약도 많은데,
  //    하루치 로그는 많아야 수십 건이라 메모리 필터가 훨씬 싸고 단순하다.

  let dailyTotal = 0; // 오늘 모든 기기 합계
  let otherDevicesLastHour = 0; // 최근 1시간, 나를 뺀 기기들의 합계

  snap.forEach((doc) => {
    const l = doc.data();
    const n = Number(l.scrollCount) || 0; // 문자열/누락이어도 NaN 이 안 섞이게 방어

    // ① 일간 — 오늘 00:00 이후면 무조건 더한다 (내 기기 것 포함)
    if (l.timestamp >= dayStart) dailyTotal += n;

    // ② 시간당 — 최근 1시간 && "내가 아닌 기기" 것만 더한다
    //    내 것을 빼는 이유: 앱은 자기 로컬 윈도우(Room)를 이미 갖고 있고
    //    거기에 이 값을 "더한다". 내 것까지 주면 내 스크롤이 두 번 세진다.
    //    (l.deviceId || 'legacy') — 1학기 앱이 올린 옛 문서엔 deviceId 필드가 없다.
    if (l.timestamp >= hourStart && (l.deviceId || "legacy") !== deviceId) {
      otherDevicesLastHour += n;
    }
  });

  return { dateKST, dailyTotal, otherDevicesLastHour };
}

// ═════════════════════════════════════════════════════════════
// 개입 상태 읽기 — blockUntil / lastShownMilestone (D6)
// ═════════════════════════════════════════════════════════════
// 이 값들은 3주차의 POST /block, POST /milestone 이 채운다.
// 지금(2주차)은 users/{uid} 문서 자체가 없어서 기본값만 나간다.
async function readInterventionState(userId, dateKST) {
  const doc = await db.collection("users").doc(userId).get();
  const d = doc.exists ? doc.data() : {}; // 문서 없으면 빈 객체로 취급
  const shown = d.lastShownMilestone || {};
  const answered = d.lastAnsweredMilestone || {};
  const shownAt = d.lastShownMilestoneAt || {};
  const answeredAt = d.lastAnsweredMilestoneAt || {};

  // daily 마일스톤은 "오늘 몇 개에서 팝업 띄웠나" 라서 날짜가 바뀌면 의미가 없다.
  // 저장된 날짜와 오늘이 다르면 shown·answered 둘 다 -1 로 내려보낸다.
  const sameDay = d.milestoneDate === dateKST;

  const now = Date.now();

  // 시간당 단계는 마지막 기록에서 1시간이 지나면 만료다 (2026-09-30 추가).
  // 시간당 윈도우가 롤링 1시간이라, 1시간 전에 찍힌 단계는 그 근거가 된 스크롤이
  // 이미 윈도우에서 빠졌다는 뜻 → 그 단계를 다시 넘으면 팝업이 다시 떠야 한다.
  // 이게 없으면 아침에 찍힌 값이 하루 종일 남아 오후 팝업을 막는다 (결함 원인).
  //
  // 앱도 같은 판단을 하지만(시각을 같이 내려보내므로), 서버가 먼저 걸러
  // 다른 클라이언트가 붙어도 같은 결함이 재발하지 않게 한다.
  function freshHourly(value, at) {
    if (value === undefined || value === null) return -1;
    if (value === -1) return -1;
    if (typeof at !== "number") return -1; // 시각을 모르면 믿지 않는다
    return now - at > HOURLY_TTL_MS ? -1 : value;
  }
  function freshHourlyAt(value, at) {
    return freshHourly(value, at) === -1 ? null : at;
  }

  // 이미 지난 차단은 내려보내지 않는다.
  let blockUntil = d.blockUntil ?? null;
  if (blockUntil !== null && blockUntil <= now) blockUntil = null;

  return {
    // [6주차] 계정 단위 설정 — 다른 기기에서 바꾼 값이 이 기기에도 따라오게
    nickname: normalizeNickname(d.nickname),
    appMode: d.appMode === "normal" || d.appMode === "hard" ? d.appMode : null,
    blockUntil,
    // shown — 아직 팝업을 안 띄운 기기가 같은 단계를 새로 띄우지 않게 (억제)
    lastShownMilestone: {
      hourly: freshHourly(shown.hourly, shownAt.hourly),
      daily: sameDay ? (shown.daily ?? -1) : -1,
    },
    // answered — 이미 팝업이 떠 있는 기기가 그걸 닫게 (해제). 9/23 추가
    lastAnsweredMilestone: {
      hourly: freshHourly(answered.hourly, answeredAt.hourly),
      daily: sameDay ? (answered.daily ?? -1) : -1,
    },
    // 각 값이 언제 찍혔는지 (2026-09-30 추가) — 앱이 "시간당은 1시간 안,
    // 일간은 오늘 것만" 걸러 쓰는 데 필요하다. 만료·미기록이면 null.
    lastShownMilestoneAt: {
      hourly: freshHourlyAt(shown.hourly, shownAt.hourly),
      daily: sameDay ? (shownAt.daily ?? null) : null,
    },
    lastAnsweredMilestoneAt: {
      hourly: freshHourlyAt(answered.hourly, answeredAt.hourly),
      daily: sameDay ? (answeredAt.daily ?? null) : null,
    },
  };
}

// ═════════════════════════════════════════════════════════════
// GET /sync?deviceId=...
// ═════════════════════════════════════════════════════════════
// 앱이 부르는 시점 (D2 / D3):
//   · 타겟 앱 진입 직후 (미전송분 flush 를 먼저 하고 나서)
//   · 타겟 앱 보는 동안 1분마다
//   · FCM 으로 COUNT_UPDATED 를 받았을 때
// → 쇼츠를 안 보고 있으면 아예 안 부른다 = 놀고 있는 기기는 트래픽 0 (비기능 요구사항)
router.get("/sync", verifyToken, async (req, res) => {
  try {
    // userId 는 쿼리가 아니라 검증된 토큰에서.
    const userId = req.userId;

    // deviceId 는 "누구를 제외할지" 를 정하는 값이라 반드시 필요하다.
    const { deviceId } = req.query;
    if (!isValidDeviceId(deviceId)) {
      return res
        .status(400)
        .json({ error: "deviceId 쿼리가 필요합니다 (영문/숫자/-/_ 8~64자)" });
    }

    // now 를 한 번만 찍어 전부에 같은 값을 쓴다.
    const now = Date.now();

    // 세 조회는 서로 무관하므로 동시에 실행. 순서대로 await 하면 응답이 3배 느려진다.
    const [counts, state, deviceCount, limits, mode] = await Promise.all([
      computeCounts(userId, deviceId, now),
      readInterventionState(userId, toKSTDateString(now)),
      countActiveDevices(userId),
      readLimits(userId, now), // 예약 시각이 지났으면 여기서 승격된다
      modeUtil.readMode(userId, now), // [12/4] 모드 예약(하드 → 일반)도 시각이 지났으면 여기서 적용 (§12)
    ]);

    // 이 기기가 "방금 sync 했다" 고 기록 → COUNT_UPDATED 수신 자격(최근 2분)의 근거.
    // await 하지 않는다: 기다릴 이유가 없고, 실패해도 응답은 정상이어야 한다.
    devicesRef(userId)
      .doc(deviceId)
      .get()
      .then((doc) => {
        if (!doc.exists) return;
        // [11/11] 이 기기의 설치 시각(heartbeat 가 저장)으로 절전 보정 — 아침 첫 신호가 /sync 여도 밤사이를 공백으로 안 친다
        presence
          .noteAlive(userId, now, { installedAt: doc.data().installedAt ?? null })
          .catch((err) => logger.warn(`aliveAt 갱신 실패 — ${err.message}`));
        return doc.ref.update({ lastSyncAt: now, lastSeenAt: now });
      })
      .catch((err) => logger.warn(`lastSyncAt 갱신 실패 — ${err.message}`));
    // [11/5] /sync 도 "살아 있다" 신호 — 위 .then 안에서 남긴다 (11/11: 기기 설치 시각이 필요해서 옮김)

    res.json({
      serverTime: now, // 앱이 기기 시계 차이를 보정할 때 쓸 수 있음
      date: counts.dateKST, // 어느 날짜 기준인지 (자정 경계 디버깅용)
      dailyTotal: counts.dailyTotal, // 앱: 로컬 일간값을 이걸로 "덮어쓰기"
      otherDevicesLastHour: counts.otherDevicesLastHour, // 앱: 로컬 1시간 윈도우에 "더하기"
      deviceCount, // 앱: 2 이상이면 배치 주기 1분
      blockUntil: state.blockUntil, // 앱: 남은 시간만큼 차단 (3주차)
      lastShownMilestone: state.lastShownMilestone, // 앱: 같은 팝업을 새로 띄우지 않기
      lastAnsweredMilestone: state.lastAnsweredMilestone, // 앱: 떠 있는 팝업 닫기
      // 각 값이 찍힌 시각 (2026-09-30 추가). 만료됐거나 기록이 없으면 null.
      lastShownMilestoneAt: state.lastShownMilestoneAt,
      lastAnsweredMilestoneAt: state.lastAnsweredMilestoneAt,
      // [6주차] 아래 셋은 저장된 적이 없으면 null — 앱은 null 이면 로컬 값을 그대로 둔다
      // [10/25] 닉네임이 없으면 키를 안 보낸다 (null → 앱에서 "null" 글자가 되는 문제)
      ...(state.nickname ? { nickname: state.nickname } : {}),
      appMode: mode.appMode, // "normal" | "hard" | null
      // [12/4] 다음 주 월요일부터 일반으로 바뀌는 예약. 없어도 null 로 키는 꼭 넣는다 (앱이 키가 있으면 서버 값을 따름)
      pendingMode: mode.pendingMode, // "normal" | null
      pendingModeAt: mode.pendingModeAt, // ms | null
      limits: limits
        ? {
            hourlyLimit: limits.hourlyLimit,
            dailyLimit: limits.dailyLimit,
            pendingHourlyLimit: limits.pendingHourlyLimit,
            pendingDailyLimit: limits.pendingDailyLimit,
            pendingEffectiveAt: limits.pendingEffectiveAt,
          }
        : null,
    });

    logger.info(
      `sync — userId: ${userId}, device: ${deviceId}, daily ${counts.dailyTotal}, othersLastHour ${counts.otherDevicesLastHour}, devices ${deviceCount}`,
    );

    // ── 응답을 보낸 "뒤에" 다른 기기를 깨운다 (D3 2단계 동기화의 1단계) ──
    // FCM 발송은 수백 ms 걸린다. 응답 전에 하면 진입 동기화가 그만큼 늦어진다.
    // 기기가 1대면 깨울 상대가 없으므로 Firestore 읽기를 아낀다.
    if (deviceCount >= 2) {
      sendDataToOtherDevices(userId, deviceId, "FLUSH");
    }
  } catch (err) {
    logger.error(`sync 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

module.exports = { router };
