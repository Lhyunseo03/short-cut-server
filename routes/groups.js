// 그룹 만들기 / 목록 / 상세 / 현황 / 구성원 통계
// groups/{gid}
//   name          그룹 이름 (1~30자)
//   description   그룹 설명 (0~200자)
//   goal          { dailyLimit, hourlyLimit } 그룹 한도
//   approvalRate  한도 변경 투표의 찬성률 (%)
//   maxMembers    정원 (기본 10)
//   memberCount   현재 인원
//   createdBy     만든 사람 uid (관리자는 아님)
//   createdAt     만든 시각(ms)
// groups/{gid}/members/{userId}
//   displayName   가입할 때의 구글 계정 이름
//   joinedAt      가입 시각(ms)
//   (포인트, 선물 관련 필드는 utils/points.js 참고)
// users/{uid}.groupIds
//   내가 속한 그룹 목록. arrayUnion / arrayRemove 로만 바꾼다.
// 관리자가 없어서 권한 검사는 '이 그룹 멤버인가'만 한다. 한도는 투표로만 바꾼다.

const express = require("express");
const { db, admin } = require("../utils/firebase");
const logger = require("../utils/logger");
const { verifyToken } = require("../middleware/auth");
// 표시 이름은 users/{uid}.nickname 한 곳에만 저장하고 읽을 때 합친다.
// (멤버 문서에 박아두면 닉네임 변경 시 가입한 그룹 수만큼 고쳐야 함)
const {
  saveNickname,
  resolveDisplayName,
  resolveDisplayNames,
} = require("../utils/nickname");
// 그룹 화면 숫자 (오늘 합계, 최근 1시간, 마지막 스크롤, 마지막 접속)
const groupStats = require("../utils/groupStats");
const { toKSTDateString } = require("../utils/time");
// 월요일 한도 적용이 지났으면 읽기 전에 처리 (routes/proposals.js)
const { settle } = require("./proposals");
// 포인트: 점수, 벌금통, 지난주 결과
const points = require("../utils/points");
// 그룹을 만들 때 선물을 같이 건다 (POINTS_API.md §11-7)
const { parseGift, newGiftDoc, firstGiftFields, GIFT_REQUIRED_ERROR } = require("../utils/giftRules");

// 그룹 문서에 적용 시각이 지난 pendingGoal 이 있으면 적용하고 다시 읽는다.
// sweeper(1분)를 기다리지 않고 월요일 0시 직후 첫 조회부터 새 한도가 보이게.
async function freshGroupDoc(gDoc) {
  const g = gDoc.data();
  if (g && g.pendingGoal && Date.now() >= g.pendingGoal.effectiveAt) {
    await settle(gDoc.id);
    return gDoc.ref.get();
  }
  return gDoc;
}

const router = express.Router();

const MAX_MEMBERS_DEFAULT = 10;
const MAX_GROUPS_PER_USER = 5; // G1: 한 사람은 그룹 5개까지 (랭킹 집계 비용 상한 - NFR)
const MAX_MEMBERS_LIMIT = 20;

function groupsRef() {
  return db.collection("groups");
}
function membersRef(gid) {
  return groupsRef().doc(gid).collection("members");
}
function userRef(uid) {
  return db.collection("users").doc(uid);
}

// 입력 검증 - 앱이 보낸 값을 그대로 믿지 않는다.
// 길이 상한을 두는 이유: 문서 크기, 화면 깨짐 방지, 그리고 장난 입력 차단.
function validateCreate(body) {
  const { name, description, goal, approvalRate, maxMembers } = body;

  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.trim().length > 30
  ) {
    return { error: "name 은 1~30자 문자열이어야 합니다" };
  }
  if (
    description !== undefined &&
    (typeof description !== "string" || description.length > 200)
  ) {
    return { error: "description 은 200자 이하 문자열이어야 합니다" };
  }
  if (!goal || typeof goal !== "object") {
    return { error: "goal { dailyLimit, hourlyLimit } 이 필요합니다" };
  }

  const { dailyLimit, hourlyLimit } = goal;
  for (const [k, v] of [
    ["dailyLimit", dailyLimit],
    ["hourlyLimit", hourlyLimit],
  ]) {
    if (!Number.isInteger(v) || v < 1 || v > 100000) {
      return { error: `goal.${k} 은 1 이상의 정수여야 합니다` };
    }
  }
  // 시간당 한도가 하루 한도보다 크면 시간당 한도가 영원히 안 걸린다 -> 사용자 실수일 가능성이 높다
  if (hourlyLimit > dailyLimit) {
    return { error: "goal.hourlyLimit 은 dailyLimit 보다 클 수 없습니다" };
  }

  if (
    !Number.isInteger(approvalRate) ||
    approvalRate < 1 ||
    approvalRate > 100
  ) {
    return { error: "approvalRate 는 1~100 사이의 정수여야 합니다" };
  }

  if (maxMembers !== undefined) {
    if (
      !Number.isInteger(maxMembers) ||
      maxMembers < 2 ||
      maxMembers > MAX_MEMBERS_LIMIT
    ) {
      return {
        error: `maxMembers 는 2~${MAX_MEMBERS_LIMIT} 사이의 정수여야 합니다`,
      };
    }
  }
  return null;
}

// 앱에 내려보낼 그룹 요약 형태
function toGroupSummary(doc) {
  const d = doc.data();
  return {
    groupId: doc.id,
    name: d.name,
    description: d.description || "",
    goal: d.goal,
    approvalRate: d.approvalRate,
    memberCount: d.memberCount ?? 0,
    maxMembers: d.maxMembers ?? MAX_MEMBERS_DEFAULT,
    createdAt: d.createdAt,
    // 투표로 통과해 다음 주 월요일에 적용될 한도 (없으면 null)
    pendingGoal: d.pendingGoal ?? null,
    lockedUntil: d.lockedUntil ?? null,
  };
}

// POST /groups  { name, description?, goal, approvalRate, maxMembers?, gift }
// 만든 사람이 바로 첫 멤버가 된다.
// 그룹 문서, 멤버 문서, users.groupIds 를 배치 하나로 써서
// 일부만 저장되는 일이 없게 한다.
router.post("/groups", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;

    const bad = validateCreate(req.body);
    if (bad) return res.status(400).json(bad);
    // 선물 필수 - 없거나 형식이 틀리면 그룹을 만들지 않는다 (§11-7)
    const gift = parseGift(req.body.gift);
    if (gift.error) return res.status(400).json({ error: GIFT_REQUIRED_ERROR });

    const { name, description, goal, approvalRate, maxMembers, nickname } =
      req.body;
    const now = Date.now();

    // 앱이 nickname 을 보내면 users/{uid}.nickname 에 저장하고 그 값을 쓴다.
    // 안 보냈거나 형식이 이상하면 저장된 닉네임 -> 구글 이름 -> 이메일 앞부분 순.
    // 닉네임이 이상하다고 그룹 생성을 400 으로 막지는 않는다.
    // 한 사람은 그룹 5개까지
    const uSnap = await userRef(userId).get();
    const myGroups = (uSnap.exists ? uSnap.data().groupIds : null) || [];
    if (myGroups.length >= MAX_GROUPS_PER_USER) {
      return res
        .status(409)
        .json({
          error: `그룹은 ${MAX_GROUPS_PER_USER}개까지 참여할 수 있어요`,
        });
    }

    const displayName =
      (await saveNickname(userId, nickname)) ||
      (await resolveDisplayName(userId));

    const gRef = groupsRef().doc(); // 문서 ID 자동 생성
    const giftRef = gRef.collection("gifts").doc(`g_${gRef.collection("gifts").doc().id}`);
    const batch = db.batch();

    batch.set(gRef, {
      name: name.trim(),
      description: (description || "").trim(),
      goal: {
        dailyLimit: goal.dailyLimit,
        hourlyLimit: goal.hourlyLimit,
      },
      approvalRate,
      maxMembers: maxMembers ?? MAX_MEMBERS_DEFAULT,
      memberCount: 1,
      createdBy: userId, // 관리자가 아님. 표시용
      createdAt: now,
    });

    batch.set(membersRef(gRef.id).doc(userId), {
      userId,
      displayName,
      joinedAt: now,
      // 3단계 랭킹용 캐시 자리. 지금은 0 - 앱이 null 을 만나 터지지 않게 미리 만들어 둔다.
      todayCount: 0,
      lastHourCount: 0,
      lastScrollAt: null,
      countsUpdatedAt: now,
      lastSeenAt: now,
      // 만든 사람도 첫 주는 대기 (POINTS_API.md §6) - 첫 주는 전원 연습 주간,
      // 첫 월요일 00:05 에 다 같이 1,000점으로 시작. 안 그러면 첫 주에 혼자 벌금 내고 혼자 받고 혼자 1등
      waitingWeek: points.weekKey(now),
      // 만들면서 건 선물 - 다음 월요일부터 참가
      ...firstGiftFields(giftRef.id, points.weekKey(now), now),
    });
    batch.set(giftRef, newGiftDoc({ ownerId: userId, ownerNickname: displayName, name: gift.name, price: gift.price, now }));

    // merge: true - users/{uid} 문서에는 blockUntil, lastShownMilestone 등이 이미 있다.
    batch.set(
      userRef(userId),
      { groupIds: admin.firestore.FieldValue.arrayUnion(gRef.id) },
      { merge: true },
    );

    await batch.commit();

    logger.success(
      `그룹 생성 — gid: ${gRef.id}, name: ${name.trim()}, by: ${userId}`,
    );
    const created = await gRef.get();
    res.status(201).json({ status: "ok", groupId: gRef.id, group: toGroupSummary(created), giftRegistered: true });
  } catch (err) {
    logger.error(`그룹 생성 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /groups - 내가 속한 그룹 목록
// users/{uid}.groupIds 를 읽고 getAll 로 한 번에 가져온다.
router.get("/groups", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;

    const uDoc = await userRef(userId).get();
    const ids = (uDoc.exists ? uDoc.data().groupIds : null) || [];

    if (ids.length === 0) {
      return res.json({ count: 0, maxGroups: MAX_GROUPS_PER_USER, groups: [] });
    }

    const rawDocs = await db.getAll(...ids.map((id) => groupsRef().doc(id)));
    // 월요일 적용이 지난 그룹은 적용 후 다시 읽는다 - 앱이 여기서 그룹 한도를 받아 저장하므로
    const docs = await Promise.all(
      rawDocs.map((d) => (d.exists ? freshGroupDoc(d) : d)),
    );

    // 그룹 카드의 "내 오늘 카운트" - 모든 기기 합계. 그룹마다 같은 값이라 한 번만 센다
    const now = Date.now();
    const { todayCount } = await groupStats.liveCounts(userId, now);

    // 그룹마다 내 이번 주 점수. 대기 중이면 null - 키는 꼭 넣는다 (앱이 "키 있고 null" = 대기로 읽음)
    const live = docs.filter((d) => d.exists);
    const myMemberDocs = live.length
      ? await db.getAll(...live.map((d) => membersRef(d.id).doc(userId)))
      : [];
    const wk = points.weekKey(now);

    // 이미 사라진 그룹 ID 가 배열에 남아 있을 수 있다 (탈퇴, 해체 경합).
    // 목록에서 조용히 뺀다.
    const groups = live.map((d, i) => ({
      ...toGroupSummary(d),
      myTodayCount: todayCount,
      myPoints: points.pointsOf(myMemberDocs[i].exists ? myMemberDocs[i].data() : null, wk),
      mySavedPoints: points.savedOf(myMemberDocs[i].exists ? myMemberDocs[i].data() : null), // 적립 포인트
    }));
    groups.sort((a, b) => b.createdAt - a.createdAt); // 최근 만든 것부터

    res.json({ count: groups.length, maxGroups: MAX_GROUPS_PER_USER, groups });
  } catch (err) {
    logger.error(`그룹 목록 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// 공통 - 그룹이 있고 내가 멤버인지 확인. 문제가 있으면 { status, error }
async function loadGroupAsMember(gid, userId) {
  if (typeof gid !== "string" || gid.length === 0 || gid.length > 128) {
    return { status: 400, error: "groupId 가 잘못되었습니다" };
  }
  // 그룹 문서와 내 멤버 문서를 동시에 읽는다 (차례로 읽으면 왕복이 두 번)
  const [raw, meDoc] = await Promise.all([
    groupsRef().doc(gid).get(),
    membersRef(gid).doc(userId).get(),
  ]);
  if (!raw.exists) return { status: 404, error: "존재하지 않는 그룹입니다" };
  // 멤버 여부 확인 - 관리자 개념이 없으므로 검사는 이것 하나뿐
  if (!meDoc.exists) return { status: 403, error: "이 그룹의 멤버가 아닙니다" };
  const gDoc = await freshGroupDoc(raw); // 월요일 적용이 지났으면 반영
  return { gDoc };
}

// 멤버 목록 + 표시 이름. 가입순.
// 표시 이름은 읽는 시점에 users/{uid}.nickname 에서 합친다.
// 멤버 문서의 displayName 은 nickname 이 없을 때 쓰는 예비값 (1단계에 만들어진 옛 데이터).
async function namedMembers(gid) {
  const snap = await membersRef(gid).get();
  const ids = [];
  const fallbacks = {};
  const joined = {};
  const raw = {};
  snap.forEach((doc) => {
    ids.push(doc.id);
    const m = doc.data();
    raw[doc.id] = m; // 점수, 대기 계산용 (weekPoints, waitingWeek)
    if (m.displayName && m.displayName !== "이름 없음")
      fallbacks[doc.id] = m.displayName;
    joined[doc.id] = m.joinedAt ?? null;
  });
  const names = await resolveDisplayNames(ids, fallbacks);
  return ids
    .map((uid) => ({
      userId: uid,
      displayName: names.get(uid) || "이름 없음",
      joinedAt: joined[uid],
      member: raw[uid],
    }))
    .sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0));
}

// 멤버 행에 isMe 를 붙인다 (캐시된 행은 여러 사람이 같이 쓰므로 복사해서 붙인다)
function withIsMe(rows, userId) {
  return rows.map((r) => ({ ...r, isMe: r.userId === userId }));
}

// GET /groups/:gid - 그룹 상세 + 멤버 목록
// 멤버가 아니면 403. 가입 전 미리보기는 GET /invites/{code} 가 한다.
// 서버는 숫자만 주고 순위나 색 같은 표시는 앱이 계산한다.
// todayCount, lastHourCount 등은 utils/groupStats.js 에서 계산한다.
router.get("/groups/:gid", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid } = req.params;
    const now = Date.now();
    // 멤버 확인, 멤버 목록, 벌금통을 동시에 읽는다. 멤버가 아니면 읽은 건 버리고 403
    const [g, members, pot] = await Promise.all([
      loadGroupAsMember(gid, userId),
      namedMembers(gid).catch(() => null),
      points.potToday(gid, now).catch(() => null),
    ]);
    if (g.error) return res.status(g.status).json({ error: g.error });
    const rows = await groupStats.memberRows(gid, members || (await namedMembers(gid)), now);
    const lw = g.gDoc.data().lastWeek;
    res.json({
      group: toGroupSummary(g.gDoc),
      memberCount: rows.length,
      members: withIsMe(rows, userId),
      // 포인트 - 오늘 벌금통, 지난주 결과, 이번 주 월요일
      pot: pot || (await points.potToday(gid, now)),
      lastWeek: lw ? { weekStart: lw.weekStart, ranking: lw.ranking || [] } : null,
      weekStart: points.weekKey(now),
      serverTime: now,
    });
  } catch (err) {
    logger.error(`그룹 상세 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /groups/:gid/status - 그룹 화면 새로고침용
// 앱이 10초마다 부른다. 그룹 설명 없이 숫자만 준다.
// 같은 그룹은 5초 동안 계산 결과를 재사용한다.
router.get("/groups/:gid/status", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid } = req.params;
    const now = Date.now();
    // 멤버 확인, 멤버 목록, 벌금통을 동시에 읽는다. 멤버가 아니면 읽은 건 버리고 403
    const [g, members, pot] = await Promise.all([
      loadGroupAsMember(gid, userId),
      namedMembers(gid).catch(() => null),
      points.potToday(gid, now).catch(() => null),
    ]);
    if (g.error) return res.status(g.status).json({ error: g.error });
    const rows = await groupStats.memberRows(gid, members || (await namedMembers(gid)), now);
    const goal = g.gDoc.data().goal || null;

    res.json({
      groupId: gid,
      goal, // 앱이 빨강/초록(일간), 종(시간당) 판단에 쓴다
      date: toKSTDateString(now),
      members: withIsMe(rows, userId),
      pot: pot || (await points.potToday(gid, now)), // 홈 벌금통 30초 갱신 (POINTS_API.md §8 질문 1)
      weekStart: points.weekKey(now),
      serverTime: now,
    });
  } catch (err) {
    logger.error(`그룹 현황 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /groups/:gid/members/:uid - 구성원 상세
// 오늘 스크롤 수, 팝업 수, 최근 1시간, 기기별 상태(마지막 접속, 로그아웃, 권한 꺼짐)
// 보는 사람과 대상 둘 다 이 그룹 멤버여야 한다.
router.get("/groups/:gid/members/:uid", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid, uid } = req.params;
    const g = await loadGroupAsMember(gid, userId);
    if (g.error) return res.status(g.status).json({ error: g.error });

    if (typeof uid !== "string" || uid.length === 0 || uid.length > 128) {
      return res.status(400).json({ error: "userId 가 잘못되었습니다" });
    }
    const target = await membersRef(gid).doc(uid).get();
    if (!target.exists) {
      return res.status(404).json({ error: "이 그룹의 멤버가 아닙니다" });
    }

    const now = Date.now();
    const fallback = target.data().displayName;
    const [name, counts, dev, popups, uDoc, week] = await Promise.all([
      resolveDisplayName(
        uid,
        fallback && fallback !== "이름 없음" ? fallback : undefined,
      ),
      groupStats.liveCounts(uid, now),
      groupStats.deviceSummary(uid),
      groupStats.todayPopupCount(uid, now),
      userRef(uid).get(),
      groupStats.lastNDaysCounts(uid, 7, now), // 앱 계약: last7Days
    ]);
    const gData = g.gDoc.data();
    const u = uDoc.exists ? uDoc.data() : {};

    // 기기별 마지막 스크롤: 기기 문서(/userlogs 가 갱신) 와 오늘 로그 중 더 최근 값
    const devices = dev.devices.map((d) => {
      const fromLogs = counts.perDevice[d.deviceId] ?? null;
      const lastScrollAt =
        d.lastScrollAt === null
          ? fromLogs
          : fromLogs === null
            ? d.lastScrollAt
            : Math.max(d.lastScrollAt, fromLogs);
      return {
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        lastSeenAt: d.lastSeenAt,
        lastScrollAt,
        loggedOutAt: d.loggedOutAt,
        permissionsOk: d.permissionsOk,
        permissionsOffSince: d.permissionsOffSince,
      };
    });

    const lastScrollAt = [counts.latestLogAt, u.lastScrollAt ?? null]
      .filter((v) => v !== null && v !== undefined)
      .reduce((a, b) => Math.max(a, b), -Infinity);

    res.json({
      groupId: gid,
      goal: g.gDoc.data().goal || null,
      member: {
        userId: uid,
        displayName: name,
        nickname: name,
        joinedAt: target.data().joinedAt ?? null,
        isMe: uid === userId,
        todayCount: counts.todayCount,
        lastHourCount: counts.lastHourCount,
        todayPopupCount: popups,
        todayPopups: popups, // 앱 GroupApi 가 읽는 이름
        lastScrollAt: lastScrollAt === -Infinity ? null : lastScrollAt,
        lastSeenAt: dev.lastSeenAt,
        permissionsOk: dev.permissionsOk,
        loggedOut: dev.loggedOut,
        loggedOutAt: dev.loggedOutAt,
        devices,
        // 최근 7일 (오늘 포함) + 그날 그룹 일간 한도 - 상세 화면 막대 7개
        last7Days: week.map((d) => ({
          ...d,
          dailyLimit: groupStats.goalOnDate(gData, d.date).dailyLimit,
        })),
      },
      date: toKSTDateString(now),
      serverTime: now,
    });
  } catch (err) {
    logger.error(`구성원 상세 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// 구성원 통계 공통 - 내가 멤버, 대상도 멤버
async function loadTarget(req) {
  const { gid, uid } = req.params;
  const g = await loadGroupAsMember(gid, req.userId);
  if (g.error) return g;
  if (typeof uid !== "string" || uid.length === 0 || uid.length > 128) {
    return { status: 400, error: "userId 가 잘못되었습니다" };
  }
  const target = await membersRef(gid).doc(uid).get();
  if (!target.exists) return { status: 404, error: "이 그룹의 멤버가 아닙니다" };
  return { gid, uid, gData: g.gDoc.data() };
}

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// GET /groups/:gid/members/:uid/daily?date=YYYY-MM-DD - 그룹원 하루 통계
// 개인 /stats/{uid}/daily 와 같은 모양에 그날 그룹 한도와 그룹 팝업 시각을 더한다.
router.get("/groups/:gid/members/:uid/daily", verifyToken, async (req, res) => {
  try {
    const t = await loadTarget(req);
    if (t.error) return res.status(t.status).json({ error: t.error });

    const now = Date.now();
    const date = req.query.date ?? toKSTDateString(now);
    if (!DATE_RE.test(date)) {
      return res.status(400).json({ error: "date 는 YYYY-MM-DD 형식이어야 합니다" });
    }

    const [stats, alertSnap] = await Promise.all([
      groupStats.dayStats(t.uid, date),
      groupsRef().doc(t.gid).collection("alerts")
        .where("userId", "==", t.uid)
        .where("date", "==", date)
        .get(),
    ]);
    const goal = groupStats.goalOnDate(t.gData, date);
    const alerts = alertSnap.docs
      .map((d) => d.data())
      .filter((a) => typeof a.at === "number")
      .sort((x, y) => x.at - y.at)
      .map((a) => ({ type: a.kind || a.type, stage: a.stage ?? null, at: a.at, delta: a.delta ?? 0 }));

    res.json({
      groupId: t.gid,
      userId: t.uid,
      date,
      totalScroll: stats.totalScroll,
      hourlyGraph: stats.hourlyGraph,
      byPlatform: stats.byPlatform,
      dailyLimit: goal.dailyLimit,
      hourlyLimit: goal.hourlyLimit,
      alerts,
      serverTime: now,
    });
  } catch (err) {
    logger.error(`구성원 하루 통계 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /groups/:gid/members/:uid/monthly?date=YYYY-MM - 그룹원 달력
// 날짜별 스크롤 합 + 그날 그룹 일간 한도 (투표로 바뀌기 전 날짜는 옛 한도). 미래 날짜는 안 준다.
router.get("/groups/:gid/members/:uid/monthly", verifyToken, async (req, res) => {
  try {
    const t = await loadTarget(req);
    if (t.error) return res.status(t.status).json({ error: t.error });

    const now = Date.now();
    const month = req.query.date ?? req.query.month ?? toKSTDateString(now).slice(0, 7);
    if (!MONTH_RE.test(month)) {
      return res.status(400).json({ error: "date 는 YYYY-MM 형식이어야 합니다" });
    }
    const days = (await groupStats.monthlyDailyCounts(t.uid, month, now)).map((d) => ({
      ...d,
      dailyLimit: groupStats.goalOnDate(t.gData, d.date).dailyLimit,
    }));
    res.json({ groupId: t.gid, userId: t.uid, month, goal: t.gData.goal || null, days, serverTime: now });
  } catch (err) {
    logger.error(`구성원 달력 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /groups/:gid/points/history?days=7 - 최근 정산
router.get("/groups/:gid/points/history", verifyToken, async (req, res) => {
  try {
    const g = await loadGroupAsMember(req.params.gid, req.userId);
    if (g.error) return res.status(g.status).json({ error: g.error });
    const n = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 14);
    const snap = await groupsRef().doc(req.params.gid).collection("potDays").get();
    const days = snap.docs
      .map((d) => d.data())
      .filter((p) => p.settled)
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .slice(0, n)
      .map((p) => ({
        date: p.date,
        pot: p.pot ?? (p.fines || 0) + (p.carriedIn || 0),
        winners: p.winners || [],
        carried: p.carriedOut || 0,
      }));
    res.json({ groupId: req.params.gid, days });
  } catch (err) {
    logger.error(`정산 이력 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

module.exports = {
  router,
  groupsRef,
  membersRef,
  MAX_MEMBERS_DEFAULT,
  MAX_GROUPS_PER_USER,
};
