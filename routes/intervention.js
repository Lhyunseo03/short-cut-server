// 팝업, 차단 상태를 기기끼리 맞추는 API
// 전부 users/{uid} 에 저장한다 (기기별이 아니라 계정 단위).
//   blockUntil             그만보기 차단이 끝나는 시각(ms). 없으면 null
//   lastShownMilestone     { hourly, daily } 마지막으로 띄운 팝업 단계. 없으면 -1
//   lastAnsweredMilestone  { hourly, daily } 마지막으로 답한 팝업 단계. 없으면 -1
//   milestoneDate          daily 값이 어느 날짜 것인지. 날짜가 바뀌면 무효
// shown 과 answered 를 나눈 이유
//   shown    다른 기기가 같은 팝업을 또 띄우지 않게
//   answered 다른 기기에 떠 있는 같은 팝업을 닫게
// 값이 하나면 '떴다'와 '답했다'를 구분할 수 없다.

const express = require("express");
const { db } = require("../utils/firebase");
const logger = require("../utils/logger");
const { verifyToken } = require("../middleware/auth");
const { sendDataToOtherDevices } = require("../utils/fcm");
const { toKSTDateString } = require("../utils/time");
const { isValidDeviceId } = require("./devices");
const modeUtil = require("../utils/mode"); // 모드 예약 (§12)
// 로그아웃을 그룹에 알린다
const { pushToGroup } = require("../utils/groupPush");
const { resolveDisplayName } = require("../utils/nickname");
// 수상 제외 판정 기록 - 권한 꺼짐 누적, 신호 공백, 로그아웃 날짜
const presence = require("../utils/presence");

// 권한 상태가 바뀐 순간을 기록 - 그룹 화면의 "권한 꺼짐(… 이후)"
//   켜짐 -> 꺼짐 : permissionsOffSince = 지금
//   꺼짐 유지    : 그대로 (처음 꺼진 시각 유지)
//   꺼짐 -> 켜짐 : null
function permissionFields(prev, permissionsOk, now) {
  if (permissionsOk === undefined) return {};
  if (permissionsOk === true)
    return { permissionsOk: true, permissionsOffSince: null };
  const since =
    prev && prev.permissionsOk === false && prev.permissionsOffSince
      ? prev.permissionsOffSince
      : now;
  return { permissionsOk: false, permissionsOffSince: since };
}

const router = express.Router();

// users/{uid} 문서 참조 - devices 서브컬렉션의 부모이기도 하다
function userRef(userId) {
  return db.collection("users").doc(userId);
}

// 시간당 마일스톤의 유효 기간 - 마지막 기록에서 1시간.
// 시간당 윈도우가 롤링 1시간이라, 1시간 전에 찍힌 단계는 그 근거가 된 스크롤이
// 이미 윈도우에서 빠졌다는 뜻이다. 그래서 읽을 때 -1 로 내려보낸다.
const HOURLY_TTL_MS = 60 * 60 * 1000;

// 앱이 보낸 값을 숫자로 정리한다. 안 보냈거나 숫자가 아니면 null(= 건드리지 않음).
function parseMilestone(v) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 단계는 마지막으로 받은 값을 그대로 저장한다.
// 처음엔 max 로 했는데, 아침에 찍힌 50 이 하루 종일 남아서
// 오후에 다른 기기의 팝업이 제대로 안 떴다.
// 앱은 팝업을 띄울 때와 리셋할 때만 보내므로 마지막 값이 곧 현재 단계다.
// 언제 찍힌 값인지(...At)도 같이 저장해서 오래된 값은 읽을 때 거른다.

// POST /block  { deviceId, blockUntil }
// 그만보기를 눌러 5분 차단이 시작되면 앱이 부른다.
// blockUntil 은 남은 시간이 아니라 끝나는 시각(ms)이다.
// 남은 시간으로 보내면 전송이 늦은 만큼 다른 기기 차단이 늦게 끝난다.
router.post("/block", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { deviceId, blockUntil } = req.body;

    if (!isValidDeviceId(deviceId)) {
      return res.status(400).json({ error: "deviceId 형식이 잘못되었습니다" });
    }
    if (typeof blockUntil !== "number" || !Number.isFinite(blockUntil)) {
      return res
        .status(400)
        .json({ error: "blockUntil 은 숫자(Unix ms)여야 합니다" });
    }

    const now = Date.now();
    // 이미 지난 시각을 저장하면 다른 기기가 의미 없는 값을 받게 된다.
    // 0 이나 과거 시각은 "차단 해제"로 해석해 null 로 지운다.
    const value = blockUntil > now ? blockUntil : null;

    // merge: true - devices 서브컬렉션이나 다른 필드를 건드리지 않고 이 필드만 갱신
    await userRef(userId).set({ blockUntil: value }, { merge: true });

    logger.success(
      `block 저장 — userId: ${userId}, device: ${deviceId}, blockUntil: ${value ?? "해제"}`,
    );
    res.json({ status: "ok", blockUntil: value });

    // 다른 기기가 다음 /sync(최대 1분)를 기다리지 않고 바로 알도록 깨운다.
    // COUNT_UPDATED 를 받은 앱은 GET /sync 를 다시 부르고, 거기에 blockUntil 이 실려 간다.
    sendDataToOtherDevices(userId, deviceId, "COUNT_UPDATED");
  } catch (err) {
    logger.error(`block 저장 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /milestone  { deviceId, hourly, daily, answered }
//   팝업이 떴을 때        answered 없음 -> shown 만 갱신
//   사용자가 답했을 때    answered: true -> shown, answered 둘 다 갱신
//   시간당 단계 리셋      { hourly: -1 } -> 둘 다 -1
// hourly, daily 중 해당 없는 쪽은 안 보내면 된다.
router.post("/milestone", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { deviceId, hourly, daily, answered } = req.body;

    if (!isValidDeviceId(deviceId)) {
      return res.status(400).json({ error: "deviceId 형식이 잘못되었습니다" });
    }
    if (hourly === undefined && daily === undefined) {
      return res
        .status(400)
        .json({ error: "hourly 또는 daily 중 하나는 있어야 합니다" });
    }
    if (answered !== undefined && typeof answered !== "boolean") {
      return res
        .status(400)
        .json({ error: "answered 는 boolean 이어야 합니다" });
    }

    const now = Date.now();
    const todayKST = toKSTDateString(now);

    const doc = await userRef(userId).get();
    const d = doc.exists ? doc.data() : {};
    const shownPrev = d.lastShownMilestone || {};
    const ansPrev = d.lastAnsweredMilestone || {};
    const shownAtPrev = d.lastShownMilestoneAt || {};
    const ansAtPrev = d.lastAnsweredMilestoneAt || {};

    // 저장된 daily 값이 어제 것이면 이미 의미가 없다 -> -1 에서 새로 시작
    const sameDay = d.milestoneDate === todayKST;

    const shown = {
      hourly: shownPrev.hourly ?? -1,
      daily: sameDay ? (shownPrev.daily ?? -1) : -1,
    };
    const ans = {
      hourly: ansPrev.hourly ?? -1,
      daily: sameDay ? (ansPrev.daily ?? -1) : -1,
    };
    const shownAt = {
      hourly: shownAtPrev.hourly ?? null,
      daily: sameDay ? (shownAtPrev.daily ?? null) : null,
    };
    const ansAt = {
      hourly: ansAtPrev.hourly ?? null,
      daily: sameDay ? (ansAtPrev.daily ?? null) : null,
    };

    // 보낸 종류만 갱신한다. 안 보낸 종류는 위에서 읽어둔 값 그대로.
    for (const [kind, raw] of [
      ["hourly", hourly],
      ["daily", daily],
    ]) {
      const v = parseMilestone(raw);
      if (v === null) continue;

      // shown 은 언제나 마지막 값으로 (max 아님 - 위 주석 참고)
      shown[kind] = v;
      shownAt[kind] = v === -1 ? null : now;

      // answered 는 사용자가 답했을 때만.
      // 단 -1(리셋)은 answered 여부와 무관하게 따라간다 - 안 그러면 시간당이
      // 회복된 뒤 같은 단계를 다시 넘었을 때 "이미 답한 단계"로 잡혀 팝업이 영영 안 뜬다.
      if (answered || v === -1) {
        ans[kind] = v;
        ansAt[kind] = v === -1 ? null : now;
      }
    }

    await userRef(userId).set(
      {
        lastShownMilestone: shown,
        lastAnsweredMilestone: ans,
        lastShownMilestoneAt: shownAt,
        lastAnsweredMilestoneAt: ansAt,
        milestoneDate: todayKST,
      },
      { merge: true },
    );

    logger.success(
      `milestone 저장 — userId: ${userId}, device: ${deviceId}, ` +
        `shown(h${shown.hourly}/d${shown.daily}) answered(h${ans.hourly}/d${ans.daily})${answered ? " [응답]" : ""}`,
    );
    res.json({
      status: "ok",
      lastShownMilestone: shown,
      lastAnsweredMilestone: ans,
      lastShownMilestoneAt: shownAt,
      lastAnsweredMilestoneAt: ansAt,
    });

    // 응답일 때만 다른 기기를 깨운다.
    // "떴다"는 알릴 이유가 없다(그 기기는 어차피 자기 카운트로 판단) - 푸시를 아낀다.
    // "답했다"는 다른 기기에 떠 있는 팝업을 닫아야 하므로 즉시 알린다.
    if (answered) {
      sendDataToOtherDevices(userId, deviceId, "COUNT_UPDATED");
    }
  } catch (err) {
    logger.error(`milestone 저장 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /heartbeat  { deviceId, permissionsOk }
// 앱이 10분마다 보낸다. 살아 있다는 신호와 권한 상태.
// 그룹 화면의 마지막 접속 / 권한 꺼짐 표시와 포인트 정산에 쓴다.
router.post("/heartbeat", verifyToken, async (req, res) => {
  try {
    const { deviceId, permissionsOk } = req.body;

    if (!isValidDeviceId(deviceId)) {
      return res.status(400).json({ error: "deviceId 형식이 잘못되었습니다" });
    }
    if (permissionsOk !== undefined && typeof permissionsOk !== "boolean") {
      return res
        .status(400)
        .json({ error: "permissionsOk 는 boolean 이어야 합니다" });
    }

    const now = Date.now();
    const ref = userRef(req.userId).collection("devices").doc(deviceId);
    const doc = await ref.get();
    if (!doc.exists) {
      // 등록 안 된 기기가 heartbeat 를 보내는 건 정상 흐름이 아니다.
      // 여기서 문서를 만들면 토큰 없는 유령 기기가 생기므로 404 로 알려
      // 앱이 /devices/register 를 다시 부르게 한다.
      return res.status(404).json({ error: "등록되지 않은 기기입니다" });
    }

    // permissionFields 대신 presence.permissionUpdate - 같은 규칙 + 그날 꺼진 시간을 기기별로 쌓는다
    // 앱이 보내는 설치 시각, 서비스 시작 시각 (절전 보정용). 이상한 값은 무시
    const { installedAt, aliveSince } = req.body;
    const inst = typeof installedAt === "number" && installedAt > 0 && installedAt <= now + 5 * 60 * 1000 ? installedAt : null;
    const data = {
      lastSeenAt: now,
      ...presence.permissionUpdate(doc.data(), permissionsOk, now),
    };
    if (inst !== null) data.installedAt = inst;
    if (typeof aliveSince === "number" && aliveSince > 0) data.aliveSince = aliveSince;
    await ref.update(data);
    res.json({ status: "ok", serverTime: now });

    // "살아 있다" 신호 - 신호 공백 3시간 판정용 (응답 뒤, 실패해도 무시)
    presence
      .noteAlive(req.userId, now, { installedAt: inst ?? doc.data().installedAt ?? null })
      .catch((e) => logger.warn(`aliveAt 갱신 실패 — ${e.message}`));
  } catch (err) {
    logger.error(`heartbeat 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /logout  { deviceId }
// 로그아웃 버튼을 누르면 signOut 전에 부른다 (로그아웃 뒤에는 토큰이 없어서 못 보냄).
// 문서는 안 지우고 로그아웃 시각만 남긴다.
// 이 기기는 푸시 대상과 기기 수에서 빠지고, 다시 로그인하면 register 에서 풀린다.
router.post("/logout", verifyToken, async (req, res) => {
  try {
    const { deviceId } = req.body;

    if (!isValidDeviceId(deviceId)) {
      return res.status(400).json({ error: "deviceId 형식이 잘못되었습니다" });
    }

    const now = Date.now();
    const ref = userRef(req.userId).collection("devices").doc(deviceId);
    const doc = await ref.get();
    if (!doc.exists) {
      return res.status(404).json({ error: "등록되지 않은 기기입니다" });
    }

    // 꺼져 있던 권한 시간은 로그아웃 순간까지 쌓아 둔다
    await ref.update({ loggedOutAt: now, lastSeenAt: now, ...presence.permissionUpdate(doc.data(), undefined, now) });
    // 그날 로그아웃 기록 -> 그날 벌금통 수상 제외
    await presence.noteLogout(req.userId, now);

    logger.info(`로그아웃 — userId: ${req.userId}, deviceId: ${deviceId}`);
    res.json({ status: "ok", loggedOutAt: now });

    // 내가 속한 그룹들에 "로그아웃" 알림. 응답 뒤라 실패해도 앱에 영향 없음
    notifyLogout(req.userId, doc.data().deviceName || "기기").catch((e) =>
      logger.warn(`로그아웃 그룹 알림 실패 — ${e.message}`),
    );
  } catch (err) {
    logger.error(`logout 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

async function notifyLogout(userId, deviceName) {
  const u = await userRef(userId).get();
  const gids = (u.exists ? u.data().groupIds : null) || [];
  if (gids.length === 0) return;
  const name = await resolveDisplayName(userId);
  const groups = await db.getAll(
    ...gids.map((g) => db.collection("groups").doc(g)),
  );
  for (const g of groups) {
    if (!g.exists) continue;
    const groupName = g.data().name || "그룹";
    pushToGroup(g.id, userId, {
      type: "MEMBER_LOGOUT",
      groupName,
      title: groupName,
      body: `${name} 님이 ${deviceName}에서 로그아웃했어요`,
      extra: { userId },
    });
  }
}

// POST /mode  { deviceId, mode: "normal" | "hard" }
// POST /mode/reserve  { deviceId, mode: "normal" }
// 모드는 기기가 아니라 계정 설정이다. 한 기기에서 바꾸면 다른 기기도 바뀐다.
// 하드 -> 일반은 바로 안 바뀌고 다음 주 월요일 00:00 으로 예약된다 (utils/mode.js).
//   /mode hard            바로 하드, 예약이 있으면 취소
//   /mode normal          지금 하드면 예약, 일반이면 그대로
//   /mode/reserve normal  지금 하드면 예약, 일반이면 아무 일도 안 함
// 응답과 /sync 에 appMode, pendingMode, pendingModeAt 을 항상 넣는다 (없으면 null).
async function handleMode(req, res, { reserveOnly }) {
  try {
    const userId = req.userId;
    const { deviceId, mode } = req.body || {};

    if (!isValidDeviceId(deviceId)) {
      return res.status(400).json({ error: "deviceId 형식이 잘못되었습니다" });
    }
    if (reserveOnly ? mode !== "normal" : mode !== "normal" && mode !== "hard") {
      return res.status(400).json({
        error: reserveOnly ? 'mode 는 "normal" 이어야 합니다' : 'mode 는 "normal" 또는 "hard" 여야 합니다',
      });
    }

    const now = Date.now();
    const out = await modeUtil.changeMode(userId, mode, now);

    logger.success(
      `mode ${reserveOnly ? "예약 요청" : "저장"} — userId: ${userId}, device: ${deviceId}, 요청 ${mode} → 지금 ${out.appMode}` +
        (out.pendingMode ? `, 예약 ${out.pendingMode} (${toKSTDateString(out.pendingModeAt)} 부터)` : ""),
    );
    res.json({
      status: "ok",
      appMode: out.appMode,
      pendingMode: out.pendingMode,
      pendingModeAt: out.pendingModeAt,
      appModeAt: now,
    });

    // 지금 쇼츠를 보고 있는 다른 기기가 바로 /sync 해서 새 모드, 예약을 받게 깨운다 (바뀐 게 있을 때만)
    if (out.action !== "none") sendDataToOtherDevices(userId, deviceId, "COUNT_UPDATED");
  } catch (err) {
    logger.error(`mode 저장 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}
router.post("/mode", verifyToken, (req, res) => handleMode(req, res, { reserveOnly: false }));
router.post("/mode/reserve", verifyToken, (req, res) => handleMode(req, res, { reserveOnly: true }));

// HOURLY_TTL_MS 는 sync.js 도 쓴다 (읽을 때 만료된 시간당 단계를 -1 로 내리기 위해).
// 두 곳에 같은 숫자를 적으면 한쪽만 고쳐서 어긋나므로 여기서 내보낸다.
module.exports = { router, HOURLY_TTL_MS, permissionFields };
