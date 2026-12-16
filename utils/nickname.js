// 닉네임 저장 / 조회
// users/{uid}.nickname 한 곳에만 저장한다.
// 그룹 멤버 문서마다 넣어 두면 닉네임을 바꿀 때 그룹 수만큼 고쳐야 해서,
// 한 곳에 두고 읽을 때 합친다.
// 없을 때 순서: nickname -> 멤버 문서의 displayName -> 구글 계정 이름 -> 이메일 앞부분 -> "이름 없음"
// 앱은 /devices/register, POST /groups, POST /groups/join 에서 nickname 을 보낸다.

const { db, admin } = require("./firebase");
const logger = require("./logger");

const NICKNAME_MAX = 20;

// 앱이 보낸 nickname 을 확인하고 다듬는다.
// 빈 값, 공백, 너무 긴 값은 안 보낸 것으로 친다 (400 을 내지 않음).
// "null", "undefined" 글자도 안 보낸 것으로 친다.
//   서버가 nickname: null 을 보내면 안드로이드에서 "null" 이라는 글자로 읽혀서
//   그게 닉네임으로 저장된 적이 있다.
function normalizeNickname(value) {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (t.length === 0 || t.length > NICKNAME_MAX) return null;
  if (t === "null" || t === "undefined") return null;
  return t;
}

// users/{uid}.nickname 에 저장. merge 라서 blockUntil, groupIds 등 기존 필드는 그대로.
// 값이 없으면 아무것도 쓰지 않는다 (기존 닉네임을 null 로 덮지 않게).
async function saveNickname(userId, value) {
  const nickname = normalizeNickname(value);
  if (!nickname) return null;
  try {
    await db.collection("users").doc(userId).set({ nickname }, { merge: true });
  } catch (err) {
    // 닉네임 저장 실패로 본 요청(기기 등록, 그룹 생성)까지 죽이지 않는다.
    logger.error(`nickname 저장 실패 — uid: ${userId}, ${err.message}`);
  }
  return nickname;
}

// 여러 사용자의 닉네임을 한 번에 구한다. 반환: Map<uid, string>
// fallbacks: { uid: 멤버 문서에 있던 이름 } - nickname 이 없을 때 쓴다.
// 구글 계정 이름은 둘 다 없는 사용자만 getUsers 로 한 번에 조회한다.
async function resolveDisplayNames(userIds, fallbacks = {}) {
  const out = new Map();
  if (userIds.length === 0) return out;

  const refs = userIds.map((uid) => db.collection("users").doc(uid));
  const docs = await db.getAll(...refs);

  const needAuth = [];
  docs.forEach((doc, i) => {
    const uid = userIds[i];
    const nickname = doc.exists ? normalizeNickname(doc.data().nickname) : null;
    if (nickname) {
      out.set(uid, nickname);
    } else if (fallbacks[uid]) {
      out.set(uid, fallbacks[uid]);
    } else {
      needAuth.push(uid);
    }
  });

  if (needAuth.length > 0) {
    try {
      const result = await admin
        .auth()
        .getUsers(needAuth.map((uid) => ({ uid })));
      for (const u of result.users) {
        out.set(
          u.uid,
          u.displayName || (u.email ? u.email.split("@")[0] : "이름 없음"),
        );
      }
    } catch (err) {
      logger.error(`구글 계정 이름 조회 실패 — ${err.message}`);
    }
    // 조회에 실패했거나 계정이 사라진 경우까지 채운다
    for (const uid of needAuth) if (!out.has(uid)) out.set(uid, "이름 없음");
  }

  return out;
}

// 한 사람용 편의 함수
async function resolveDisplayName(userId, fallback) {
  const map = await resolveDisplayNames(
    [userId],
    fallback ? { [userId]: fallback } : {},
  );
  return map.get(userId) || "이름 없음";
}

module.exports = {
  NICKNAME_MAX,
  normalizeNickname,
  saveNickname,
  resolveDisplayNames,
  resolveDisplayName,
};
