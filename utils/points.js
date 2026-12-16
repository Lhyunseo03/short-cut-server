// 그룹 포인트
// 점수는 주(월요일 시작)마다 따로 저장한다.
// groups/{gid}/members/{uid}
//   weekPoints   { "2026-11-02": 880, ... } 그 주 점수. 키가 없으면 1,000
//   waitingWeek  가입한 주. 그 주는 대기
//   savedPoints  적립 포인트. 정산에서 받은 만큼 쌓이고 월요일에도 유지. 선물을 사면 줄어든다
//   giftRegistered, giftWeek  선물을 건 적이 있는지, 처음 건 주
//   openGiftId   지금 걸려 있는 내 선물
// 주별로 나눈 이유
//   새 주에는 키가 없어서 따로 리셋하지 않아도 1,000 이 된다.
//   월요일 00:05 에 일요일분을 정산할 때 월요일에 들어온 벌금과 섞이지 않는다.
// groups/{gid}/potDays/{YYYY-MM-DD}
//   fines      그날 벌금 합계
//   carriedIn  전날에서 넘어온 금액
//   settled, settledAt, winners, carriedOut  정산 결과
// groups/{gid}  lastSettledDate, lastWeek { weekStart, ranking[] }
// groups/{gid}/alerts/{alertId}                 앱이 보낸 alert (재전송 거르기, 팝업 시각)
// groups/{gid}/alertKeys/{uid}_{type}_{stage}   기기 두 대 중복 거르기
// groups/{gid}/pushKeys/...                     다른 멤버 푸시 횟수 제한

const { db } = require("./firebase");
const { toKSTDateString, startOfKSTDay } = require("./time");
const { weekKey, DAY_MS } = require("./week");

const START_POINTS = 1000;
const FINE = { hourly: 10, daily: 100 };
const HOURLY_DUP_WINDOW_MS = 60 * 60 * 1000;
const KEEP_WEEKS = 3;

const groupRef = (gid) => db.collection("groups").doc(gid);
const potRef = (gid, date) => groupRef(gid).collection("potDays").doc(date);

// 이 주(월요일 날짜)부터 가입한 사람은 선물을 걸어야 참가한다. 배포한 주로 맞춘다.
//   그 전 주에 가입해 이미 참가 중인 사람은 해당 없음 (대기로 내리지 않는다)
const GIFT_START_WEEK = process.env.GIFT_START_WEEK || "2026-11-16";

// 선물을 걸어야 참가하는 멤버인가
function needsGift(member) {
  return !!member && typeof member.waitingWeek === "string" && member.waitingWeek >= GIFT_START_WEEK;
}

// 그 주에 대기 중인가
//   가입한 주 = 대기. 선물 조건이 붙은 멤버는 선물을 걸기 전까지 계속 대기, 건 주까지 대기 (다음 월요일부터 참가)
function isWaiting(member, wk) {
  if (!member) return false;
  if (member.waitingWeek === wk) return true;
  if (!needsGift(member) || wk < member.waitingWeek) return false;
  if (!member.giftRegistered) return true;
  return typeof member.giftWeek === "string" && member.giftWeek >= wk;
}

// 적립 포인트 (없으면 0)
function savedOf(member) {
  const v = member && member.savedPoints;
  return typeof v === "number" ? v : 0;
}

// 그 주 점수. 대기면 null
function pointsOf(member, wk) {
  if (!member || isWaiting(member, wk)) return null;
  const v = (member.weekPoints || {})[wk];
  return typeof v === "number" ? v : START_POINTS;
}

// weekPoints 에 delta 를 더한 새 맵 (오래된 주는 정리)
function addPoints(member, wk, delta) {
  const wp = { ...((member && member.weekPoints) || {}) };
  wp[wk] = (typeof wp[wk] === "number" ? wp[wk] : START_POINTS) + delta;
  const keys = Object.keys(wp).sort();
  while (keys.length > KEEP_WEEKS) delete wp[keys.shift()];
  return wp;
}

function nextDate(date) {
  return toKSTDateString(startOfKSTDay(date) + DAY_MS);
}

// 월요일인가 (KST)
function isMonday(date) {
  return new Date(startOfKSTDay(date) + 9 * 60 * 60 * 1000).getUTCDay() === 1;
}

// 오늘 벌금통 { today, carried, settlesAt }
async function potToday(gid, now = Date.now()) {
  const date = toKSTDateString(now);
  const s = await potRef(gid, date).get();
  const p = s.exists ? s.data() : {};
  const carried = p.carriedIn || 0;
  return {
    today: (p.fines || 0) + carried,
    carried,
    settlesAt: startOfKSTDay(date) + DAY_MS, // 오늘 24:00 (실제 정산은 5분 뒤)
  };
}

module.exports = {
  START_POINTS,
  FINE,
  HOURLY_DUP_WINDOW_MS,
  groupRef,
  potRef,
  GIFT_START_WEEK,
  needsGift,
  isWaiting,
  savedOf,
  pointsOf,
  addPoints,
  nextDate,
  isMonday,
  potToday,
  weekKey,
};
