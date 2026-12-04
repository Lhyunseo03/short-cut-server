// ─────────────────────────────────────────────────────────────
// utils/giftLeave.js — 주고받기 전에 한쪽이 그룹을 나갈 때 선물 정리 (12/5, POINTS_API.md §11-8)
//
// 전에는 판 사람이 전달 전에 나가면 산 사람이 포인트만 쓰고 선물을 못 받았다. 탈퇴를 막는 대신 탈퇴할 때 정리한다.
// 대상: 나가는 사람이 낀 status "sold" 선물 전부 ("received" 는 건드리지 않는다)
//   판 사람이 나감 → 산 사람의 savedPoints += price (환불) → 선물 삭제 → 산 사람에게 GIFT_REFUNDED
//   산 사람이 나감 → 선물 삭제 (거래가 끝난 것으로 친다. 다시 열지 않는다. 환불 없음) → 판 사람에게 GIFT_RETURNED
//   나가는 사람이 걸어 둔 열린 선물 → 삭제 (전부터 하던 것)
// **탈퇴와 한 트랜잭션**으로 한다 — 환불만 되고 선물이 남거나 그 반대가 되지 않게.
//   planLeave(tx, …) 는 읽기만 한다 (Firestore 트랜잭션은 읽기를 전부 먼저 해야 한다). 돌려준 plan.apply(tx) 가 쓰기.
// 알려진 틈: 실제로는 전달했는데 산 사람이 "받았어요" 를 안 누른 채 판 사람이 나가면 산 사람은 선물도 받고 포인트도 돌려받는다.
//   같은 그룹은 아는 사이라는 전제라 그대로 둔다.
// ─────────────────────────────────────────────────────────────

const { db } = require("./firebase");
const logger = require("./logger");
const points = require("./points");
const { resolveDisplayNames } = require("./nickname");
const { pushToUsers } = require("./groupPush");

const giftsRef = (gid) => points.groupRef(gid).collection("gifts");
const memberRef = (gid, uid) => points.groupRef(gid).collection("members").doc(uid);

// 트랜잭션 안에서 — 읽기만. 나가는 사람이 낀 선물과, 환불받을 사람들의 멤버 문서를 읽는다
async function planLeave(tx, gid, userId) {
  const owned = await tx.get(giftsRef(gid).where("ownerId", "==", userId));
  const bought = await tx.get(giftsRef(gid).where("buyerId", "==", userId));
  const deletes = []; // 지울 선물 ref
  const refunds = new Map(); // buyerId → { amount, gifts: [...] }
  const notices = []; // 트랜잭션 뒤에 보낼 알림

  owned.forEach((d) => {
    const g = d.data();
    if (g.status === "open") deletes.push(d.ref);
    else if (g.status === "sold") {
      deletes.push(d.ref);
      if (g.buyerId && g.buyerId !== userId) {
        const r = refunds.get(g.buyerId) || { amount: 0, gifts: [] };
        r.amount += Number(g.price) || 0;
        r.gifts.push({ giftId: d.id, ...g });
        refunds.set(g.buyerId, r);
      }
    }
  });
  bought.forEach((d) => {
    const g = d.data();
    if (g.status !== "sold" || g.ownerId === userId) return;
    deletes.push(d.ref);
    notices.push({ type: "GIFT_RETURNED", to: g.ownerId, gift: { giftId: d.id, ...g } });
  });

  // 환불받을 사람의 멤버 문서 (이미 나간 사람이면 환불할 곳이 없다 — 선물만 지운다)
  const buyerSnaps = [];
  for (const buyerId of refunds.keys()) buyerSnaps.push(await tx.get(memberRef(gid, buyerId)));

  return {
    apply(tx2) {
      for (const s of buyerSnaps) {
        if (!s.exists) continue;
        const r = refunds.get(s.id);
        let saved = points.savedOf(s.data());
        for (const g of r.gifts) {
          saved += Number(g.price) || 0;
          notices.push({ type: "GIFT_REFUNDED", to: s.id, gift: g, savedPoints: saved });
        }
        tx2.update(s.ref, { savedPoints: saved });
      }
      for (const ref of deletes) tx2.delete(ref);
    },
    notices,
    deleted: deletes.length,
  };
}

// 트랜잭션이 끝난 뒤 — 알림 보내기. 실패해도 탈퇴는 이미 끝났다
async function sendNotices(gid, groupName, leaverId, notices) {
  if (!notices || notices.length === 0) return;
  try {
    const fallbacks = {};
    for (const n of notices) {
      if (n.gift.ownerNickname) fallbacks[n.gift.ownerId] = n.gift.ownerNickname;
      if (n.gift.buyerId && n.gift.buyerNickname) fallbacks[n.gift.buyerId] = n.gift.buyerNickname;
    }
    const names = await resolveDisplayNames([leaverId], fallbacks).catch(() => new Map());
    const leaver = names.get(leaverId) || fallbacks[leaverId] || "이름 없음";
    for (const n of notices) {
      const g = n.gift;
      if (n.type === "GIFT_REFUNDED") {
        logger.success(`선물 환불 — gid: ${gid}, '${g.name}' ${g.price}점 → ${n.to} (판 사람 ${leaverId} 탈퇴), 적립 ${n.savedPoints}`);
        pushToUsers([n.to], {
          type: "GIFT_REFUNDED", groupId: gid, groupName,
          title: `${groupName} · 선물`,
          body: `${leaver} 님이 그룹을 나가서 '${g.name}' 구매가 취소됐어요 · ${Number(g.price).toLocaleString("en-US")}점을 돌려받았어요`,
          extra: { giftId: g.giftId, giftName: g.name, ownerNickname: leaver, price: g.price, savedPoints: n.savedPoints },
        });
      } else {
        logger.info(`선물 거래 끝 — gid: ${gid}, '${g.name}' (산 사람 ${leaverId} 탈퇴), 판 사람 ${n.to}`);
        pushToUsers([n.to], {
          type: "GIFT_RETURNED", groupId: gid, groupName,
          title: `${groupName} · 선물`,
          body: `${leaver} 님이 그룹을 나가서 '${g.name}' 거래가 끝났어요. 원하면 새 선물을 걸 수 있어요`,
          extra: { giftId: g.giftId, giftName: g.name, buyerNickname: leaver },
        });
      }
    }
  } catch (err) {
    logger.error(`선물 정리 알림 실패 — gid: ${gid}, ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
// 이미 남아 있는 기록 정리 — 그룹마다 한 번만 (groups.giftCleanupAt). 정산 sweeper 가 서버 켜질 때 부른다.
//   이 규칙 전에 한쪽이 나간 "sold" 선물(ownerLeft · buyerLeft 표시가 있거나 한쪽이 멤버가 아닌 것)을 같은 규칙으로 정리.
//   판 사람이 없으면 산 사람에게 환불하고 삭제, 산 사람이 없으면 삭제. 오래된 일이라 알림은 보내지 않는다.
// ─────────────────────────────────────────────────────────────
async function cleanupOnce(gid, now = Date.now()) {
  const gRef = points.groupRef(gid);
  const done = await db.runTransaction(async (tx) => {
    const gSnap = await tx.get(gRef);
    if (!gSnap.exists || gSnap.data().giftCleanupAt) return null;
    const sold = await tx.get(giftsRef(gid).where("status", "==", "sold"));
    const members = await tx.get(gRef.collection("members"));
    const byId = new Map(members.docs.map((d) => [d.id, d]));
    const saved = new Map();
    const out = [];
    sold.forEach((d) => {
      const g = d.data();
      const ownerGone = !byId.has(g.ownerId);
      const buyerGone = !g.buyerId || !byId.has(g.buyerId);
      if (!ownerGone && !buyerGone) return; // 둘 다 있으면 정상 거래
      if (ownerGone && !buyerGone) {
        const cur = saved.has(g.buyerId) ? saved.get(g.buyerId) : points.savedOf(byId.get(g.buyerId).data());
        saved.set(g.buyerId, cur + (Number(g.price) || 0));
        out.push(`'${g.name}' 환불 ${g.price} → ${g.buyerId.slice(0, 6)}`);
      } else out.push(`'${g.name}' 삭제`);
      tx.delete(d.ref);
    });
    for (const [uid, v] of saved) tx.update(byId.get(uid).ref, { savedPoints: v });
    tx.update(gRef, { giftCleanupAt: now });
    return out;
  });
  if (done && done.length) logger.success(`남은 선물 정리 — gid: ${gid}, ${done.join(", ")}`);
  return done;
}

module.exports = { planLeave, sendNotices, cleanupOnce };
