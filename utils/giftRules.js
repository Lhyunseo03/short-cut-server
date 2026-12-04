// ─────────────────────────────────────────────────────────────
// utils/giftRules.js — 선물 값 검사 · 새 선물 문서 모양 (12/4, POINTS_API.md §11-1 · §11-7)
//
// 선물 등록(routes/gifts.js)과 가입 · 그룹 만들기(routes/invites.js · groups.js)가 같은 기준을 쓰게 한곳에 둔다.
// (gifts.js 는 groups.js 를 불러 쓰므로, groups.js 가 gifts.js 를 부르면 서로 물린다 → 공통 부분만 여기로)
// ─────────────────────────────────────────────────────────────

const NAME_MAX = 30;
const PRICE_MAX = 9999999;
const GIFT_REQUIRED_ERROR = "선물을 걸어야 참여할 수 있어요";

// { name, price } 가 맞으면 다듬어서 돌려주고, 아니면 { error }
function parseGift(raw) {
  if (!raw || typeof raw !== "object") return { error: GIFT_REQUIRED_ERROR };
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const price = raw.price;
  if (name.length < 1 || name.length > NAME_MAX) {
    return { error: `선물 이름은 1~${NAME_MAX}자로 적어 주세요` };
  }
  if (typeof price !== "number" || !Number.isInteger(price) || price < 1 || price > PRICE_MAX) {
    return { error: "가격은 1~9,999,999 사이 숫자로 적어 주세요" };
  }
  return { name, price };
}

// 새로 거는 선물 문서
function newGiftDoc({ ownerId, ownerNickname, name, price, now }) {
  return {
    ownerId, ownerNickname, name, price, status: "open",
    buyerId: null, buyerNickname: null, createdAt: now, soldAt: null, receivedAt: null, ownerLeft: false,
  };
}

// 처음 선물을 걸 때 멤버 문서에 적는 칸 (weekKey = 이번 주 월요일)
function firstGiftFields(giftId, weekKey, now) {
  return { openGiftId: giftId, giftRegistered: true, giftWeek: weekKey, giftRegisteredAt: now };
}

module.exports = { NAME_MAX, PRICE_MAX, GIFT_REQUIRED_ERROR, parseGift, newGiftDoc, firstGiftFields };
