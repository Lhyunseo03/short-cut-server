// ─────────────────────────────────────────────────────────────
// routes/gifts.js — 선물: 적립 포인트로 바꾸기 (11/19, POINTS_API.md §11)
//
// 같은 그룹은 서로 아는 사이라는 전제. 선물은 글(이름 · 가격)만 저장하고 실제 전달은 사람끼리 한다.
// 서버는 진짜인지 확인하지 않는다.
//
// Firestore 경로
//   groups/{gid}/gifts/{giftId}
//     ownerId · ownerNickname   건 사람 (닉네임은 저장 시점 값 — 읽을 때 지금 닉네임으로 바꿔 준다)
//     name (1~30자) · price (1~9,999,999, 적립 포인트)
//     status       "open"(걸려 있음) → "sold"(팔림, 전달 전) → "received"(받았어요)
//     buyerId · buyerNickname · createdAt · soldAt · receivedAt
//     ownerLeft    건 사람이 전달 전에 탈퇴했으면 true
//     buyerLeft    산 사람이 받기 전에 탈퇴했으면 true — 목록에 안 나온다 (12/5)
//   groups/{gid}/members/{uid}
//     giftRegistered  선물을 한 번이라도 걸었나 (true 가 되면 계속 true)
//     giftWeek        처음 건 주 — 대기 중이던 사람은 그 다음 주 월요일부터 참가 (utils/points.js isWaiting)
//     openGiftId      지금 걸려 있는 내 선물. 한 사람 1개라서 멤버 문서에 적어 두고 트랜잭션에서 같이 읽는다
//     savedPoints     적립 포인트. 사면 줄어든다. 판 사람에게는 가지 않는다 (소멸)
//
// 엔드포인트 (전부 그 그룹 멤버만 — 아니면 403)
//   GET  /groups/:gid/gifts                    목록
//   POST /groups/:gid/gifts                    등록 · 수정 (한 경로)
//   POST /groups/:gid/gifts/:giftId/buy        사기
//   POST /groups/:gid/gifts/:giftId/received   받았어요
// ─────────────────────────────────────────────────────────────

const express = require("express");
const { db } = require("../utils/firebase");
const logger = require("../utils/logger");
const { verifyToken } = require("../middleware/auth");
const { resolveDisplayName, resolveDisplayNames } = require("../utils/nickname");
const { pushToUsers } = require("../utils/groupPush");
const points = require("../utils/points");
const { groupsRef, membersRef } = require("./groups");

const router = express.Router();

const { NAME_MAX, PRICE_MAX, parseGift, newGiftDoc, firstGiftFields } = require("../utils/giftRules");
const KEEP_RECEIVED_MS = 7 * 24 * 60 * 60 * 1000; // 전달 완료된 선물은 7일 동안 목록에 남긴다

const giftsRef = (gid) => groupsRef().doc(gid).collection("gifts");

function badGid(gid) {
  return typeof gid !== "string" || gid.length === 0 || gid.length > 128;
}
function badGiftId(id) {
  return typeof id !== "string" || id.length === 0 || id.length > 128 || id.includes("/");
}

// 응답 모양 (POINTS_API.md §11-2). names: Map(uid → 지금 닉네임)
function toGift(id, g, names) {
  return {
    giftId: id,
    ownerId: g.ownerId,
    ownerNickname: (names && names.get(g.ownerId)) || g.ownerNickname || "이름 없음",
    name: g.name,
    price: g.price,
    status: g.status,
    buyerId: g.buyerId ?? null,
    buyerNickname: g.buyerId ? (names && names.get(g.buyerId)) || g.buyerNickname || "이름 없음" : null,
    createdAt: g.createdAt ?? null,
    soldAt: g.soldAt ?? null,
    receivedAt: g.receivedAt ?? null,
    ownerLeft: !!g.ownerLeft,
  };
}

// 지금 닉네임 — 저장된 닉네임을 예비값으로 넘긴다 (탈퇴 · 계정 삭제로 못 찾을 때)
async function namesFor(gifts) {
  const fallbacks = {};
  for (const g of gifts) {
    if (g.ownerId && g.ownerNickname) fallbacks[g.ownerId] = g.ownerNickname;
    if (g.buyerId && g.buyerNickname) fallbacks[g.buyerId] = g.buyerNickname;
  }
  const ids = Object.keys(fallbacks);
  for (const g of gifts) {
    if (g.ownerId && !ids.includes(g.ownerId)) ids.push(g.ownerId);
    if (g.buyerId && !ids.includes(g.buyerId)) ids.push(g.buyerId);
  }
  if (ids.length === 0) return new Map();
  return resolveDisplayNames(ids, fallbacks).catch(() => new Map());
}

// ═════════════════════════════════════════════════════════════
// GET /groups/:gid/gifts — 열린 선물 + 팔렸는데 아직 안 받은 선물 + 받은 지 7일 안 된 선물
// ═════════════════════════════════════════════════════════════
router.get("/groups/:gid/gifts", verifyToken, async (req, res) => {
  try {
    const { gid } = req.params;
    if (badGid(gid)) return res.status(400).json({ error: "groupId 가 잘못되었습니다" });
    const now = Date.now();
    const [me, snap] = await Promise.all([membersRef(gid).doc(req.userId).get(), giftsRef(gid).get()]);
    if (!me.exists) return res.status(403).json({ error: "이 그룹의 멤버가 아닙니다" });

    const rows = snap.docs
      .map((d) => ({ id: d.id, g: d.data() }))
      // [12/5] 산 사람이 받기 전에 탈퇴한 선물(buyerLeft)은 "주고받는 중" 에서 뺀다
      .filter(({ g }) => g.status === "open" || (g.status === "sold" && !g.buyerLeft) || (g.status === "received" && now - (g.receivedAt || 0) < KEEP_RECEIVED_MS));
    const names = await namesFor(rows.map((r) => r.g));
    // 걸려 있는 것 → 주고받는 중 → 전달 완료, 같은 상태면 최근 것부터
    const order = { open: 0, sold: 1, received: 2 };
    const stamp = (g) => g.receivedAt || g.soldAt || g.createdAt || 0;
    rows.sort((a, b) => order[a.g.status] - order[b.g.status] || stamp(b.g) - stamp(a.g));
    res.json({ groupId: gid, gifts: rows.map((r) => toGift(r.id, r.g, names)), serverTime: now });
  } catch (err) {
    logger.error(`선물 목록 조회 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════
// POST /groups/:gid/gifts   { name, price } — 등록 · 수정
// ═════════════════════════════════════════════════════════════
// 내 열린 선물이 없으면 새로 만들고, 있으면 그 선물의 이름 · 가격을 바꾼다.
// 대기 중인 멤버도 부를 수 있다 (대기 중에 거는 게 기본 흐름).
router.post("/groups/:gid/gifts", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid } = req.params;
    if (badGid(gid)) return res.status(400).json({ error: "groupId 가 잘못되었습니다" });

    // 값 검사는 가입 · 그룹 만들기와 같은 기준 (utils/giftRules.js). 여기선 gift 로 감싸지 않고 본문에 바로 온다
    const parsed = parseGift(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { name, price } = parsed;

    const now = Date.now();
    const mRef = membersRef(gid).doc(userId);
    if (!(await mRef.get()).exists) return res.status(403).json({ error: "이 그룹의 멤버가 아닙니다" });
    const nickname = await resolveDisplayName(userId); // 트랜잭션 밖에서 (재시도마다 다시 부르지 않게)

    const out = await db.runTransaction(async (tx) => {
      const mSnap = await tx.get(mRef);
      if (!mSnap.exists) return { status: 403, error: "이 그룹의 멤버가 아닙니다" };
      const m = mSnap.data();
      let gSnap = null;
      if (m.openGiftId) gSnap = await tx.get(giftsRef(gid).doc(m.openGiftId));

      if (gSnap && gSnap.exists && gSnap.data().status === "open" && gSnap.data().ownerId === userId) {
        // 수정 — 이름 · 가격만
        const g = { ...gSnap.data(), name, price, ownerNickname: nickname, updatedAt: now };
        tx.update(gSnap.ref, { name, price, ownerNickname: nickname, updatedAt: now });
        return { giftId: gSnap.id, gift: g, created: false, first: false };
      }
      // 새로 걸기
      const ref = giftsRef(gid).doc(`g_${giftsRef(gid).doc().id}`);
      const g = newGiftDoc({ ownerId: userId, ownerNickname: nickname, name, price, now });
      tx.set(ref, g);
      const first = !m.giftRegistered;
      // 처음 걸 때만 giftRegistered · giftWeek — 이번 주에 걸었으니 대기 중이던 사람은 다음 월요일부터 참가
      const upd = first ? firstGiftFields(ref.id, points.weekKey(now), now) : { openGiftId: ref.id };
      tx.update(mRef, upd);
      return { giftId: ref.id, gift: g, created: true, first };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });

    logger.info(
      `선물 ${out.created ? "등록" : "수정"} — gid: ${gid}, user: ${userId}, '${name}' ${price}점` + (out.first ? " (첫 등록)" : ""),
    );
    res.json({ status: "ok", gift: toGift(out.giftId, out.gift, new Map([[userId, nickname]])) });
  } catch (err) {
    logger.error(`선물 등록 실패 — ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════
// POST /groups/:gid/gifts/:giftId/buy — 사기
// ═════════════════════════════════════════════════════════════
// 한 트랜잭션: 선물이 열려 있나 → 내 적립이 충분한가 → 적립 차감 → sold.
// 두 사람이 동시에 눌러도 한 명만 산다 (나머지는 409).
router.post("/groups/:gid/gifts/:giftId/buy", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid, giftId } = req.params;
    if (badGid(gid) || badGiftId(giftId)) return res.status(400).json({ error: "요청이 잘못되었습니다" });
    const now = Date.now();
    const wk = points.weekKey(now);
    const mRef = membersRef(gid).doc(userId);
    if (!(await mRef.get()).exists) return res.status(403).json({ error: "이 그룹의 멤버가 아닙니다" });
    const nickname = await resolveDisplayName(userId);

    const out = await db.runTransaction(async (tx) => {
      const gRef = giftsRef(gid).doc(giftId);
      const mSnap = await tx.get(mRef);
      const gSnap = await tx.get(gRef);
      if (!mSnap.exists) return { status: 403, error: "이 그룹의 멤버가 아닙니다" };
      if (!gSnap.exists) return { status: 404, error: "없는 선물이에요" };
      const m = mSnap.data();
      const g = gSnap.data();
      const oRef = membersRef(gid).doc(g.ownerId);
      const oSnap = await tx.get(oRef);

      if (g.ownerId === userId) return { status: 403, error: "내 선물은 살 수 없어요" };
      if (!m.giftRegistered) return { status: 403, error: "선물을 걸어야 살 수 있어요" };
      if (points.isWaiting(m, wk)) return { status: 403, error: "다음 월요일부터 살 수 있어요" };
      if (g.status !== "open") return { status: 409, error: "이미 다른 사람이 가져갔어요" };
      const saved = points.savedOf(m);
      if (saved < g.price) return { status: 400, error: "적립 포인트가 부족해요" };

      const left = saved - g.price;
      tx.update(mRef, { savedPoints: left }); // 판 사람에게는 가지 않는다 (소멸)
      tx.update(gRef, { status: "sold", buyerId: userId, buyerNickname: nickname, soldAt: now });
      // 판 사람은 이제 새 선물을 걸 수 있다
      if (oSnap.exists && oSnap.data().openGiftId === giftId) tx.update(oRef, { openGiftId: null });
      return { savedPoints: left, gift: { ...g, status: "sold", buyerId: userId, buyerNickname: nickname, soldAt: now } };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });

    logger.success(`선물 구매 — gid: ${gid}, '${out.gift.name}' ${out.gift.price}점, ${userId} ← ${out.gift.ownerId}, 남은 적립 ${out.savedPoints}`);
    const names = await namesFor([out.gift]);
    res.json({ status: "ok", savedPoints: out.savedPoints, gift: toGift(giftId, out.gift, names) });

    const gDoc = await groupsRef().doc(gid).get();
    const groupName = (gDoc.exists && gDoc.data().name) || "그룹";
    pushToUsers([out.gift.ownerId], {
      type: "GIFT_BOUGHT", groupId: gid, groupName,
      title: `${groupName} · 선물`,
      body: `${nickname} 님이 '${out.gift.name}'를 가져갔어요. 전달해 주세요`,
      extra: { giftId, giftName: out.gift.name, buyerNickname: nickname },
    });
  } catch (err) {
    logger.error(`선물 구매 실패 — ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════
// POST /groups/:gid/gifts/:giftId/received — 받았어요 (산 사람만)
// ═════════════════════════════════════════════════════════════
router.post("/groups/:gid/gifts/:giftId/received", verifyToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { gid, giftId } = req.params;
    if (badGid(gid) || badGiftId(giftId)) return res.status(400).json({ error: "요청이 잘못되었습니다" });
    const now = Date.now();
    if (!(await membersRef(gid).doc(userId).get()).exists) return res.status(403).json({ error: "이 그룹의 멤버가 아닙니다" });

    const out = await db.runTransaction(async (tx) => {
      const gRef = giftsRef(gid).doc(giftId);
      const gSnap = await tx.get(gRef);
      if (!gSnap.exists) return { status: 404, error: "없는 선물이에요" };
      const g = gSnap.data();
      if (g.status === "open") return { status: 409, error: "아직 팔리지 않은 선물이에요" };
      if (g.buyerId !== userId) return { status: 403, error: "선물을 산 사람만 누를 수 있어요" };
      if (g.status === "received") return { gift: g, changed: false }; // 이미 받음 — 그대로 200
      tx.update(gRef, { status: "received", receivedAt: now });
      return { gift: { ...g, status: "received", receivedAt: now }, changed: true };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });

    const names = await namesFor([out.gift]);
    res.json({ status: "ok", gift: toGift(giftId, out.gift, names) });

    if (out.changed) {
      logger.info(`선물 전달 완료 — gid: ${gid}, '${out.gift.name}', 받은 사람 ${userId}`);
      const gDoc = await groupsRef().doc(gid).get();
      const groupName = (gDoc.exists && gDoc.data().name) || "그룹";
      const buyer = names.get(userId) || out.gift.buyerNickname || "이름 없음";
      pushToUsers([out.gift.ownerId], {
        type: "GIFT_RECEIVED", groupId: gid, groupName,
        title: `${groupName} · 선물`,
        body: `${buyer} 님이 선물을 받았다고 확인했어요`,
        extra: { giftId, giftName: out.gift.name, buyerNickname: buyer },
      });
    }
  } catch (err) {
    logger.error(`선물 받음 처리 실패 — ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 탈퇴 뒤처리 (routes/invites.js leaveGroup 이 부른다)
//   내가 건 열린 선물 → 삭제. 팔렸는데 아직 안 준 선물 → ownerLeft: true 로 남긴다.
//   내가 샀는데 아직 안 받은 선물 → buyerLeft: true (목록에서 빠진다, 12/5).
//   마지막 멤버가 나가 그룹이 사라졌으면 선물도 전부 지운다.
// ─────────────────────────────────────────────────────────────
async function onMemberLeft(gid, userId, groupDeleted = false) {
  if (groupDeleted) {
    const all = await giftsRef(gid).get();
    await Promise.all(all.docs.map((d) => d.ref.delete()));
    return all.size;
  }
  // 내가 건 선물 · 내가 산 선물을 따로 찾는다 (조건이 하나씩이라 색인이 필요 없다)
  const [owned, bought] = await Promise.all([
    giftsRef(gid).where("ownerId", "==", userId).get(),
    giftsRef(gid).where("buyerId", "==", userId).get(),
  ]);
  const jobs = [];
  owned.forEach((d) => {
    const g = d.data();
    if (g.status === "open") jobs.push(d.ref.delete());
    else if (g.status === "sold" && !g.ownerLeft) jobs.push(d.ref.update({ ownerLeft: true }));
  });
  // [12/5] 산 사람이 받기 전에 나갔다 → 받았어요 를 누를 사람이 없으니 목록에서 뺀다 (buyerLeft).
  //   문서는 기록으로 남기고, 포인트는 돌려주지 않는다. 판 사람은 팔린 순간부터 새 선물을 걸 수 있어서 막히는 건 없다
  bought.forEach((d) => {
    const g = d.data();
    if (g.status === "sold" && !g.buyerLeft) jobs.push(d.ref.update({ buyerLeft: true, buyerLeftAt: Date.now() }));
  });
  if (jobs.length) await Promise.all(jobs);
  return jobs.length;
}

module.exports = { router, giftsRef, onMemberLeft, NAME_MAX, PRICE_MAX };
