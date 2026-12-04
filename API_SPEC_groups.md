# 그룹 API 스펙 — 1단계 (G1~G3)

작성 2026-09-26 · 서버 이현서
대상 `short-cut-server` main · 기준 URL `https://short-cut-server-production.up.railway.app`

모든 요청에 `Authorization: Bearer <Firebase ID 토큰>` 이 필요하다. 없으면 `401 {"error":"인증 토큰이 없습니다"}`.

> **1단계 범위** — 그룹의 뼈대만. 초대·가입·탈퇴는 2단계, 랭킹·현황(`/status`)은 3단계.

---

## 0. 합의된 설계 (9/25 정은과 확정)

| 항목 | 결정 |
|---|---|
| 목표 필드명 | `goal { dailyLimit, hourlyLimit }` (`daily`/`hourly` 아님) |
| 계산 위치 | **서버는 숫자만.** `rank`·`isOverDaily`·`isOverHourly`·`lastSeenText` 는 앱이 계산 |
| 닉네임 | **앱이 `nickname` 을 보냄** → `users/{uid}.nickname` 에 저장. 없을 때만 구글 이름으로 폴백 (9/28 변경) |
| 관리자 | **없음** (G9). 권한 검사는 "그 그룹의 멤버인가" 하나뿐 |

---

## 1. Firestore 구조

```
groups/{gid}
  name          string   1~30자
  description   string   0~200자 (초대받은 사람이 가입 전에 보는 글)
  goal          { dailyLimit: int, hourlyLimit: int }
  approvalRate  int      1~100. 안건 통과에 필요한 찬성률 % (G9)
  maxMembers    int      기본 10, 최대 20
  memberCount   int      캐시. members 를 매번 세지 않으려고
  createdBy     string   만든 사람 uid — **관리자가 아니라 표시용**
  createdAt     number   ms

groups/{gid}/members/{userId}
  userId          string  문서 ID 와 동일
  displayName     string  가입 시점의 구글 계정 이름
  joinedAt        number  ms
  todayCount      int  \
  lastHourCount   int   |  3단계 랭킹용 캐시. 1단계에서는 0 으로 만들어만 둔다
  countsUpdatedAt num   |  (10명 × 30초마다 userLogs 집계는 NFR 2초를 못 지킴)
  lastSeenAt      num  /
  permissionsOk   bool?   G11 표시용. 아직 안 채움

users/{uid}
  groupIds  string[]   내가 속한 그룹 ID. arrayUnion/arrayRemove 로만 변경
  nickname  string     표시 이름 1~20자. POST /devices/register · POST /groups ·
                       POST /groups/join 이 받아서 저장 (9/28 추가)
```

**닉네임을 `users` 문서에 두는 이유** — 멤버 문서에 이름을 박아두면 닉네임을 바꿨을 때 가입한 모든 그룹의 멤버 문서를 고쳐야 한다. 그룹 수만큼 쓰기가 늘고, 중간에 실패하면 그룹마다 다른 이름이 보인다. `users` 한 곳에만 두고 **읽을 때 합치면** 쓰기는 한 번이고 항상 일관된다. 상세 응답의 `displayName` 은 매 요청마다 이렇게 계산된다.

**표시 이름 우선순위**
`users/{uid}.nickname` → 멤버 문서의 `displayName`(1단계에 만들어진 옛 데이터) → 구글 계정 이름 → 이메일 앞부분 → `"이름 없음"`

`nickname` 이 빈 문자열·공백뿐·20자 초과면 **무시하고 기존 값을 유지한다. 400 을 내지 않는다** — 닉네임 때문에 그룹 생성이 실패하면 사용자가 원인을 알기 어렵기 때문.

**`groupIds` 를 쓰는 이유** — `collectionGroup('members').where('userId','==',uid)` 로도 되지만 복합 색인을 따로 등록해야 한다. 한 사람이 드는 그룹은 많아야 몇 개라 배열 하나로 충분하고, 색인이 필요 없다.

---

## 2. `POST /groups` — 그룹 만들기

만든 사람이 그 자리에서 첫 멤버가 된다. 그룹 문서·멤버 문서·`users.groupIds` 세 개를 **배치 하나로** 쓴다 — 셋 중 하나만 성공해서 "목록엔 뜨는데 못 들어가는 그룹"이 생기는 걸 막는다.

**요청**
```json
{
  "name": "쇼츠 끊기",
  "description": "같이 줄여봐요",
  "goal": { "dailyLimit": 200, "hourlyLimit": 60 },
  "approvalRate": 60,
  "maxMembers": 10,
  "nickname": "현서"
}
```
`description`, `maxMembers`, `nickname` 은 선택. `maxMembers` 기본값 10.

**201 응답**
```json
{
  "status": "ok",
  "group": {
    "groupId": "AbC123...",
    "name": "쇼츠 끊기",
    "description": "같이 줄여봐요",
    "goal": { "dailyLimit": 200, "hourlyLimit": 60 },
    "approvalRate": 60,
    "memberCount": 1,
    "maxMembers": 10,
    "createdAt": 1758800000000
  }
}
```

**400 이 나는 경우**

| 조건 | 메시지 |
|---|---|
| `name` 이 빈 값이거나 30자 초과 | `name 은 1~30자 문자열이어야 합니다` |
| `description` 200자 초과 | `description 은 200자 이하 문자열이어야 합니다` |
| `goal` 없음 | `goal { dailyLimit, hourlyLimit } 이 필요합니다` |
| 한도가 1 미만 정수 아님 | `goal.dailyLimit 은 1 이상의 정수여야 합니다` |
| `hourlyLimit > dailyLimit` | `goal.hourlyLimit 은 dailyLimit 보다 클 수 없습니다` |
| `approvalRate` 가 1~100 밖 | `approvalRate 는 1~100 사이의 정수여야 합니다` |
| `maxMembers` 가 2~20 밖 | `maxMembers 는 2~20 사이의 정수여야 합니다` |

`name` 은 앞뒤 공백을 제거해서 저장한다.

---

## 3. `GET /groups` — 내가 속한 그룹 목록

**200 응답**
```json
{
  "count": 2,
  "groups": [ { "groupId": "...", "name": "...", "...": "POST 응답의 group 과 같은 형태" } ]
}
```

최근 만든 것부터 내려간다. 속한 그룹이 없으면 `{"count":0,"groups":[]}`.
이미 사라진 그룹 ID 가 `groupIds` 에 남아 있으면 목록에서 조용히 빠진다(배열 정리는 2단계 탈퇴에서).

---

## 4. `GET /groups/{gid}` — 그룹 상세 + 멤버 목록

**200 응답**
```json
{
  "group": { "groupId": "...", "name": "...", "goal": {...}, "memberCount": 3, "..." : "" },
  "memberCount": 3,
  "members": [
    {
      "userId": "abc",
      "displayName": "이현서",
      "joinedAt": 1758800000000,
      "todayCount": 0,
      "lastHourCount": 0,
      "lastScrollAt": null,
      "countsUpdatedAt": 1758800000000,
      "lastSeenAt": 1758800000000,
      "permissionsOk": null,
      "isMe": true
    }
  ],
  "serverTime": 1758800001234
}
```

멤버는 **가입순**으로 내려간다. 순위 정렬은 앱이 한다.

**`todayCount` · `lastHourCount` · `lastScrollAt` 는 3단계(10/13~)에 채운다.** 1단계·2단계 동안은 각각 `0` · `0` · `null` 로 고정이다. 필드 자체는 지금부터 내려보내므로 앱이 null 을 만나 터지지 않는다. 그때까지 앱은 **자기 행만 로컬 값으로** 표시하면 된다.

이 값들을 지금 실시간으로 계산하지 않는 이유 — 10명 × 30초 폴링이면 분당 20회 집계가 되고, `userLogs` 를 매번 스캔하면 NFR 의 "응답 2초 이내"를 못 지킨다. 3단계에서 `/userlogs` 가 들어올 때 `members/{userId}` 에 카운트를 **써 두고**, 조회는 읽기만 하게 바꾼다.

| 상태 | 언제 |
|---|---|
| `400` | `gid` 가 비었거나 128자 초과 |
| `403` | 그 그룹의 멤버가 아님 |
| `404` | 존재하지 않는 그룹 |

> 초대 링크로 들어온 사람에게 보여줄 "가입 전 미리보기"는 여기가 아니라 2단계의 `GET /invites/{code}` 가 담당한다 (인원수·설명만 보여줌).

---

## 5. 2단계 — 초대 · 가입 · 탈퇴 (10/2 추가)

### Firestore

```
invites/{code}
  code       6자 대문자+숫자 (O·0·I·1 제외). 문서 ID 와 같음
  groupId    어느 그룹 초대인가
  createdBy  만든 사람 uid
  createdAt  ms
  expiresAt  ms (생성 +24시간)
```

코드가 문서 ID 라 같은 코드가 두 번 생기는 걸 Firestore 가 막는다(`create()` 는 이미 있으면 실패 → 다시 뽑음).

### `POST /invites` — 초대 코드 만들기

**요청** `{ "groupId": "..." }`
**201** `{ "code": "A3F9K2", "groupId": "...", "expiresAt": 1759000000000 }`

멤버 누구나 만들 수 있다(관리자 없음). 부를 때마다 **새 코드**를 준다 — 한 그룹에 코드가 여럿 살아 있어도 된다.

| 상태 | 언제 |
|---|---|
| 400 | `groupId` 없음 |
| 403 | 그 그룹 멤버가 아님 |
| 404 | 없는 그룹 |

### `GET /invites/{code}` — 가입 전 미리보기 (앱용)

```json
{
  "code": "A3F9K2",
  "expiresAt": 1759000000000,
  "alreadyMember": false,
  "group": {
    "groupId": "...", "name": "...", "description": "...",
    "goal": { "dailyLimit": 200, "hourlyLimit": 60 }, "approvalRate": 60,
    "memberCount": 3, "maxMembers": 10, "isFull": false
  }
}
```

**멤버 목록·카운트는 주지 않는다** — 아직 멤버가 아닌 사람이 부르는 경로라서.
`alreadyMember: true` 면 "가입하기" 대신 "열기" 를 보여주면 된다.
코드는 소문자·공백·하이픈이 섞여 와도 받아준다 (`a3f-9k2` → `A3F9K2`).

| 상태 | 언제 |
|---|---|
| 400 | 형식이 6자가 아님 |
| 404 | 없는 코드, 또는 그룹이 사라짐 |
| **410** | 만료된 코드 — "없음" 과 구분해서 "링크가 늦었구나" 를 알 수 있게 |

### `POST /groups/join` — 코드로 가입

**요청** `{ "code": "A3F9K2", "nickname": "현서" }` (`nickname` 선택 — `users/{uid}.nickname` 에 저장)

| 상태 | 응답 |
|---|---|
| **201** | `{ "status": "ok", "groupId": "...", "memberCount": 4 }` |
| 200 | `{ "status": "ok", "groupId": "...", "alreadyMember": true }` — 이미 멤버. 인원 안 늘어남 |
| 400 / 404 / 410 | 미리보기와 같음 |
| **409** | 정원 찼음 |

**트랜잭션으로 처리한다.** 마지막 한 자리에 두 사람이 동시에 들어오면 둘 다 "9/10 이니까 된다" 를 읽고 둘 다 추가해 11명이 될 수 있다. "정원 확인 → 멤버 추가 → memberCount 증가" 를 한 덩어리로 묶었다.
개발 중 3명이 동시에 마지막 1자리에 요청하는 상황을 재현해서, 정확히 1명만 들어가고 2명은 409 를 받는 것을 확인했다.

### `DELETE /groups/{gid}/members/me` — 탈퇴

**200** `{ "status": "ok", "groupId": "...", "memberCount": 2, "groupDeleted": false }`

자기 자신만 뺄 수 있다. **남을 내보내는 기능은 없다**(관리자 없음 — G9).
**마지막 한 명이 나가면 그룹을 지운다** (`groupDeleted: true`). 초대를 만들려면 멤버여야 하므로, 빈 그룹은 아무도 다시 들어갈 수 없는 껍데기가 되기 때문.
트랜잭션이라 인원수가 어긋나지 않는다. `users/{uid}.groupIds` 에서도 빠진다.

| 상태 | 언제 |
|---|---|
| 404 | 그 그룹 멤버가 아님 |

### `GET /invite/{code}` — 초대 랜딩 페이지 (HTML, **토큰 없음**)

카톡 등으로 받은 링크를 브라우저로 여는 경로. 받은 사람은 아직 로그인 전일 수 있어서 **이 경로만 `verifyToken` 을 지나지 않는다.**

```
https://short-cut-server-production.up.railway.app/invite/A3F9K2
```

보여주는 것은 그룹 이름·설명·인원수·코드뿐이다. **멤버 이름·uid·스크롤 수는 절대 넣지 않는다.**
그룹 이름과 설명은 HTML 이스케이프한다 — 그룹 이름에 `<script>` 를 넣어도 실행되지 않는다.
정원이 찼으면 코드를 숨기고 "정원이 가득 찼어요" 를 보여준다. 없는·만료된 코드도 HTML 로 응답한다(404 / 410).

앱에서 공유할 때는 이 URL 을 그대로 보내면 된다.

---

## 6. 3단계 — 그룹 페이지 · 구성원 상세 · 구성원 일간 통계 (6주차, 10/18)

숫자만 준다. 순위 · 빨강/초록 · 종 표시 · "3분 전" 은 앱이 계산한다 (9/25 합의 그대로).
**숫자는 캐시가 아니라 읽을 때 userLogs 로 센다** — `lastHourCount` 는 업로드가 없어도 시간이 지나면 줄어야 해서.
같은 그룹을 15초 안에 다시 부르면 서버 메모리 캐시를 준다 (여러 명이 30초마다 열어도 읽기가 몰리지 않게).

### 멤버 행 (아래 세 API 공통)

| 필드 | 뜻 |
|---|---|
| `userId` · `nickname` · `displayName` | `nickname` 과 `displayName` 은 같은 값 (앱이 어느 쪽을 읽든 되게) |
| `todayCount` | 오늘(KST) 모든 기기 합계 |
| `lastHourCount` | 지금부터 1시간 전까지 모든 기기 합계 — **종(독촉) 판단용** (시간당 그룹 한도와 비교) |
| `lastScrollAt` | 마지막 스크롤 업로드 시각(ms). 없으면 null |
| `lastSeenAt` | 기기들 중 가장 최근 신호(heartbeat · sync · 등록) 시각(ms) |
| `permissionsOk` | 로그인 중인 기기 중 하나라도 권한 꺼짐이면 false, 전부 켜짐이면 true, 모르면 null |
| `loggedOut` · `loggedOutAt` | 기기가 전부 로그아웃이면 true + 마지막 로그아웃 시각 |
| `isMe` | 요청한 사람이면 true |

### `GET /groups/{gid}/status` — 그룹 페이지 30초 새로고침

```json
{ "groupId": "...", "goal": { "dailyLimit": 200, "hourlyLimit": 50 }, "date": "2026-10-18",
  "members": [ 멤버 행, ... ], "serverTime": 1792303099597 }
```
가입순. 멤버 아님 403 · 없는 그룹 404.
`GET /groups/{gid}` 의 `members` 도 **같은 실제 숫자**로 바뀌었다 (예전엔 0 이었음).

### `GET /groups/{gid}/members/{uid}` — 구성원 상세 (G5 · G11)

```json
{ "groupId": "...", "goal": {...}, "date": "2026-10-18", "serverTime": ...,
  "member": { 멤버 행 + "todayPopupCount": 3, "joinedAt": ...,
              "devices": [ { "deviceId": "...", "deviceName": "SM-X710", "lastSeenAt": ..., "lastScrollAt": ...,
                             "loggedOutAt": null, "permissionsOk": true }, ... ] } }
```
- `todayPopupCount` = 오늘 팝업에 답한 횟수 (violations)
- `devices` = 기기당 한 줄, 등록순. fcmToken 은 절대 안 나간다
- 보는 사람이 멤버가 아니면 403, 보이는 사람이 멤버가 아니면 404

### `GET /groups/{gid}/members/{uid}/daily?month=YYYY-MM` — 구성원 일간 통계 (G6)

```json
{ "groupId": "...", "userId": "...", "month": "2026-10", "goal": { "dailyLimit": 200, "hourlyLimit": 50 },
  "days": [ { "date": "2026-10-01", "count": 37 }, ..., { "date": "2026-10-18", "count": 12 } ] }
```
- `month` 생략 → 이번 달. 형식 틀리면 400. 미래 날짜는 안 준다
- 앱: `count > goal.dailyLimit` → 빨강, 아니면 초록
- `goal` 은 **지금** 그룹 한도 (투표로 한도가 바뀐 뒤 지난 날짜도 지금 한도로 비교됨 — 9주차에 이력 추가 예정)

---

## 6-1. 6주차에 같이 바뀐 것 (10/23, 정은 GroupApi.kt 계약에 맞춤)

- `GET /groups` → `{ count, maxGroups: 5, groups: [ GroupSummary + myTodayCount ] }` — `myTodayCount` = 내 오늘 합계(모든 기기)
- GroupSummary 에 `pendingGoal`(통과 후 월요일 대기 한도, 없으면 null) · `lockedUntil` 추가
- 멤버 행 `lastSeenAt` = 그 사람 **기기들의 최신 신호**(heartbeat · sync · 등록). 예전 "가입 시각" 버그 해결
- 구성원 상세 `member` 에 `todayPopups`(= todayPopupCount) · `last7Days: [{ date, count, dailyLimit }]` · 기기마다 `permissionsOffSince`
- 구성원 일간 통계 `days[]` 에 그날 그룹 일간 한도 `dailyLimit` (투표로 바뀌기 전 날짜는 옛 한도)
- **그룹 5개 제한**(G1): `POST /groups` · `POST /groups/join` → 409 `"그룹은 5개까지 참여할 수 있어요"`

## 7. FCM 그룹 알림 (7~9주차)

data message: `{ type, groupId, groupName, title, body, sentAt, ...extra }` — 알림 모양은 앱이 만든다.
받는 기기 = 대상 사람의 **로그인 중 + 토큰 있는 기기 전부** (쇼츠 안 보고 있어도 옴).

| type | 언제 | 누구에게 | extra |
|---|---|---|---|
| `GROUP_ALERT` | `POST /alerts` 가 새로 기록됐을 때 | 넘은 사람 **빼고** 전원 | userId, kind |
| `NUDGE` | 넛지 성공 | 대상 1명 | fromUserId |
| `PROPOSAL` | 제안 등록 | 제안자 빼고 전원 | proposalId |
| `VOTE_RESULT` | 투표 마감 (통과 / 부결) | 전원 | passed |
| `LIMIT_APPLIED` | 통과한 한도가 **월요일 00:00 KST** 에 적용 | 전원 | — |
| `MEMBER_JOINED` · `MEMBER_LEFT` | 새로 가입 / 탈퇴 (이미 멤버 재가입은 없음) | 본인 빼고 전원 | userId |
| `MEMBER_LOGOUT` | `POST /logout` | 그 사람이 든 모든 그룹, 본인 빼고 | userId |

## 8. 한도 초과 알림 · 넛지 (7주차, G7 · G8)

### `POST /groups/{gid}/alerts  { type: "daily"|"hourly", count }`  (`kind` 로 보내도 됨)
- `count < 그룹 한도` → 200 `{ sent: false, reason: "below-limit" }` (앱은 `count >= 한도` 일 때 보냄)
- 처음 → **201** `{ sent: true, alertId }` + GROUP_ALERT
- 같은 사람 · 같은 날(일간) / 같은 시(시간당, KST) 두 번째 → 200 `{ sent: false, reason: "duplicate" }` — **푸시 안 나감**
  - 문서 `groups/{gid}/alerts/{uid}_{date}_daily` · `{uid}_{date}_hourly_{HH}` 를 `create()` — 이미 있으면 실패하는 걸로 중복을 막는다
- type 이상 400 · 멤버 아님 403 · 없는 그룹 404

### `POST /groups/{gid}/nudge  { targetId }`  (`targetUserId` 도 됨)
- 대상의 **최근 1시간 ≥ 시간당 그룹 한도** 일 때만 (앱 종 표시와 같은 기준). 아니면 409 `"지금은 넛지를 보낼 수 없어요 …"` + `lastHourCount`
- **보낸 사람–받는 사람 쌍당 10분 1회** (제안서 G7) → 429 `"N분 뒤에 다시 보낼 수 있어요"` + `retryAfterMs`. 쌍마다 따로(A→C, B→C 독립)
- 자기 자신 400 · 대상이 멤버 아님 404 · 내가 멤버 아님 403

## 9. 한도 변경 제안 · 투표 (8~9주차, G9)

### `GET /groups/{gid}/proposal`
```json
{ "state": "none"|"open"|"passed"|"used",
  "proposal": { "proposalId", "proposedBy", "proposedByName", "dailyLimit", "hourlyLimit", "goal": {...},
                "createdAt", "closesAt", "yes", "no", "electorate", "required", "myVote": "yes"|"no"|null, "canVote" } | null,
  "lockedUntil": ms|null, "pendingGoal": { "dailyLimit", "hourlyLimit", "effectiveAt" }|null,
  "goal": {...}, "approvalRate": 60 }
```
- 우선순위 `open` > `passed`(이번 주 통과, 월요일 대기) > `used`(내가 이번 주 제안함) > `none`. 제안이 없어도 **200** (404 아님)
- `no` = 반대를 누른 수 (미투표는 마감 때 반대로 센다) · `required` = ⌈유권자 × 찬성률⌉
- `canVote: false` = 투표 중 가입한 사람

### `POST /groups/{gid}/proposals  { dailyLimit, hourlyLimit }` → 201 `{ proposalId }`
- 409: `"진행 중인 투표가 있어요"` / `"다음 주 한도 투표가 이미 끝났습니다"` / `"이번 주 제안을 이미 사용했습니다"`
- 400: 한도 형식 · 시간당 > 일간 · `"지금 한도와 같아요"`
- 그룹 문서 **트랜잭션** — 동시에 눌러도 열린 제안은 하나. 제안자는 찬성으로 들어감. 혼자인 그룹은 바로 통과

### `POST /proposals/{proposalId}/vote  { vote: "yes"|"no" }` → 200
- 409 `"이미 투표했어요"`(바꾸기 없음) / `"투표가 마감됐어요"` · 403 `"이번 투표의 투표권이 없어요"`
- 유권자 전원이 투표하면 **그 자리에서 마감** → VOTE_RESULT

### 마감 · 적용
- 24시간 또는 전원 투표 → 찬성 ≥ required 면 **통과** → `pendingGoal`, `lockedUntil` = **다음 주 월요일 00:00 KST**
- 월요일 00:00 이 지나면 그룹 한도가 바뀌고 `LIMIT_APPLIED`. 서버가 1분마다 확인 + 그룹을 읽을 때도 확인
- **투표 중 탈퇴** → 표와 분모에서 모두 빠짐 (남은 사람이 다 투표한 상태가 되면 바로 마감)

> 편지에 적힌 `POST /groups/{gid}/proposal`, `POST /groups/{gid}/proposal/vote { agree }` 도 같은 동작으로 받는다.


## 10. 그룹 포인트 (11/5) — 계약은 앱 레포 `POINTS_API.md`, 여기엔 서버 쪽 결정만

| 항목 | 서버 구현 |
|---|---|
| 점수 저장 | `members/{uid}.weekPoints { "주 월요일 날짜": 점수 }`. 키 없으면 1,000 → **월요일 리셋을 따로 쓰지 않아도 새 주엔 1,000** |
| 대기 | 가입할 때 `members/{uid}.waitingWeek` = 가입한 주. 그 주 동안 `points: null` · 차감 없음 · 정산 제외. 다음 주엔 저절로 참가. **11/11부터 만든 사람도 첫 주 대기** (새 그룹 첫 주 = 전원 연습, 그 주 `lastWeek`·`WEEK_RESULT` 없음). 배포 전 멤버는 참가 |
| 벌금 | `POST /groups/{gid}/alerts { alertId, type, count, stage, at }` → `{ points, delta, sent, reason? }`. reason = below-limit · duplicate(같은 alertId) · duplicate-stage(같은 사람·종류·단계가 시간당 60분 안 / 일간 같은 날) · waiting |
| 벌금통 | `groups/{gid}/potDays/{date} { fines, carriedIn, settled, winners, carriedOut }`. 날짜는 `at` 기준, 이미 정산된 날이면 다음 날로 |
| 정산 | 1분 타이머(proposals sweeper)가 `D+1 00:05` 지난 날 D 를 그룹마다 차례로 — 놓친 날도 따라잡음. 그룹 전체 훑기는 정산할 날이 바뀔 때만(하루 1번) |
| 수상 제외 | 그날 ① `users/{uid}.logoutDays` ② 기기 하나라도 `permOffMs` ≥ 30분 ③ 공백 ≥ 3시간. **11/14 공백 규칙:** 신호(heartbeat · /sync · 등록)가 끊긴 시간은 **그 사이에 앱을 지웠다 깐 경우만** 공백 — 처음 보는 deviceId 로 등록됐거나, 기기 `installedAt` 이 직전 신호보다 뒤. 밤 절전·폰 꺼짐은 공백 아님. 아직 신호가 끊겨 있는 구간은 **그날 신호가 한 번도 없었을 때만** 공백(= 하루 전체). 상수: `utils/presence.js`. (11/9~11/12 정산 전원 제외 → 11/13 부터 최신 앱 사용자 수상) |
| 주간 마감 | 일요일 정산 때 같이 — 이월분 버림, `groups/{gid}.lastWeek { weekStart, ranking[{userId, nickname, points, streak?}] }` (동점은 그 주 스크롤 합 적은 순), FCM `WEEK_RESULT` (myRank · myPoints) |
| 지급 | FCM `POINTS_AWARDED` (delta) — 수상자에게만 |
| 응답 | `GET /groups` 각 그룹 `myPoints`(대기면 **키 있고 null**) · `GET /groups/{gid}` `pot` `lastWeek` `weekStart` · 멤버 행 `points` `waiting` `eligible` `ineligibleReasons` · `/status` 에 `pot` |
| 그룹원 통계 | `GET /groups/{gid}/members/{uid}/daily?date=YYYY-MM-DD` (개인 /stats daily 모양 + 그날 그룹 한도 + `alerts[{type, stage, at, delta}]`) · `/monthly?date=YYYY-MM` (`days[{date, count, dailyLimit}]`). 예전 `/daily?month=` 는 지움 |
| 이력 | `GET /groups/{gid}/points/history?days=7` |

## 11. 계정 삭제 정리 (11/12, 11주차)

### `DELETE /users/{uid}`  (본인만, 남의 uid 면 403) → 200 `{ status, leftGroups, devicesRemoved }`
- 순서: ① 그 사람 `groupIds` 의 그룹 전부 탈퇴 (`DELETE /groups/{gid}/members/me` 와 같은 함수 — 마지막 1명이면 그룹 삭제 · 열린 투표 유권자/표에서 빼고 다 투표했으면 마감 · 남은 멤버에게 MEMBER_LEFT)
  → ② 이 계정으로 **로그인 중인 다른 기기**에 FCM data `{ type: "ACCOUNT_DELETED", userId }` (지우는 기기는 앱이 먼저 `/logout` 해서 빠짐. `?deviceId=` 를 주면 그 기기도 뺌)
  → ③ `users/{uid}/devices/*` · `users/{uid}` 삭제 → ④ 기존대로 userLogs · violations · limits · stats · Firebase Auth 삭제
- 그룹 탈퇴가 하나라도 실패하면 500 (계정만 지워지고 유령 멤버가 남지 않게). 다시 부르면 남은 것부터 이어서 됨
- 그 사람이 만든 초대 코드(invites)는 남겨 둠 — 24시간 뒤 만료, 그룹 가입엔 문제 없음
- 앱은 지금처럼 탈퇴 전에 그룹을 먼저 나가도 됨 (이미 나간 그룹은 목록에 없어서 서버가 건너뜀)

---

## 12. 적립 포인트 · 선물 (11/19 추가 — 자세한 규칙은 앱 레포 POINTS_API.md §2-4 · §11)

### 응답에 추가된 칸
| 어디 | 칸 | 뜻 |
|---|---|---|
| `GET /groups/{gid}` · `GET /groups/{gid}/status` 의 `members[]` | `savedPoints` | 적립 포인트. 일일 정산에서 받은 벌금통을 계속 쌓은 값. 월요일에도 그대로, 선물을 사면 줄어든다 |
| 〃 | `giftRegistered` | 선물을 한 번이라도 걸었나 |
| `GET /groups` 의 각 그룹 | `mySavedPoints` | 내 적립 포인트 |
| `GET /invites/{code}` | `giftRequired: true` | 선물을 걸어야 참가하는 그룹 |
| FCM `POINTS_AWARDED` data | `savedPoints` | 지급 뒤 적립 합계 |

### 대기 → 참가 조건
- 2026-11-16 주부터 가입한 사람(그룹을 만든 사람 포함)은 **선물을 건 다음 주 월요일**부터 참가한다. 안 걸면 계속 대기 (`waiting: true`, `points: null`).
- 그 전부터 참가 중이던 사람은 그대로 참가한다. 선물을 걸기 전에는 살 수만 없다.
- 기준 주는 `utils/points.js` 의 `GIFT_START_WEEK` (환경 변수로 바꿀 수 있음).

### 엔드포인트 (그 그룹 멤버가 아니면 전부 403, 실패는 `{ "error": "보여 줄 문구" }`)
| 메서드 · 경로 | 본문 | 응답 |
|---|---|---|
| `GET /groups/{gid}/gifts` | | `{ gifts: [gift] }` — 열린 선물 + 팔렸는데 아직 안 받은 선물 + 받은 지 7일 안 된 선물 |
| `POST /groups/{gid}/gifts` | `{ name, price }` | `{ status, gift }` — 내 열린 선물이 없으면 등록, 있으면 수정. 400: name 1~30자 · price 1~9,999,999 정수 |
| `POST /groups/{gid}/gifts/{giftId}/buy` | | `{ status, savedPoints, gift }` — 403 내 선물 · 선물 안 걺 · 대기 중 / 404 없는 선물 / 409 이미 팔림 / 400 적립 부족. 판 사람에게 `GIFT_BOUGHT` |
| `POST /groups/{gid}/gifts/{giftId}/received` | | `{ status, gift }` — 산 사람만(403). 안 팔린 선물 409. 이미 받았으면 그대로 200. 판 사람에게 `GIFT_RECEIVED` |

`gift` = `{ giftId, ownerId, ownerNickname, name, price, status("open"|"sold"|"received"), buyerId, buyerNickname, createdAt, soldAt, receivedAt, ownerLeft }`

- 산 사람의 적립에서 `price` 만큼 빠지고, 판 사람에게는 포인트가 가지 않는다.
- 탈퇴하면 걸어 둔 선물은 지워지고, 팔렸는데 아직 안 준 선물은 `ownerLeft: true` 로 남는다. 적립 포인트도 사라진다.
- 배포 후 서버가 처음 켜질 때 그룹마다 한 번, 과거 정산에서 받은 금액을 지금 멤버의 적립 포인트로 채운다 (`groups.savedBackfillAt`).

---

## 13. 가입 · 생성할 때 선물 필수 (12/4 — POINTS_API.md §11-7)

| 메서드 · 경로 | 바뀐 것 |
|---|---|
| `POST /groups` | 본문에 `gift: { name, price }` 필수. 없거나 형식이 틀리면 400 `선물을 걸어야 참여할 수 있어요` (그룹을 만들지 않는다). 응답에 `groupId`, `giftRegistered: true` 추가 |
| `POST /groups/join` | 본문에 `gift: { name, price }` 필수. 없거나 틀리면 400 (가입하지 않는다). 가입과 선물 등록은 한 트랜잭션. 응답에 `giftRegistered: true`. 이미 멤버면 지금처럼 200, `gift` 는 무시 |
| `GET /invites/{code}` | `gifts: [{ ownerNickname, name, price }]` — 지금 열려 있는 선물만, 가격 낮은 순 |

- 검사 기준은 선물 등록과 같다 (`utils/giftRules.js`): name 1~30자, price 1~9,999,999 정수.
- 이 변경 전에 들어와 선물이 없는 멤버는 그대로 둔다 (걸 때까지 대기 또는 구매 불가 — §12 의 규칙).

## 14. 모드 변경 제한 (12/4 — POINTS_API.md §12)

일반 → 하드는 바로, 하드 → 일반은 **다음 주 월요일 00:00 KST** 로 예약만 된다. 하드를 다시 고르면 예약 취소.
저장: `users/{uid}` 의 `appMode` · `pendingMode`("normal" | null) · `pendingModeAt`(ms | null). 코드는 `utils/mode.js`.

| 메서드 · 경로 | 동작 |
|---|---|
| `POST /mode { deviceId, mode: "hard" }` | 바로 하드, 걸려 있던 예약 취소 |
| `POST /mode { deviceId, mode: "normal" }` | 지금 하드면 바로 바꾸지 않고 예약으로 처리. 지금 일반이면 그대로 |
| `POST /mode/reserve { deviceId, mode: "normal" }` | 지금 하드면 예약. 이미 예약돼 있으면 그대로. 이미 일반이면 아무 일도 안 함. `mode` 가 "normal" 이 아니면 400 |
| `GET /sync` | `appMode` · `pendingMode` · `pendingModeAt` (값이 없어도 null 로 항상 넣는다) |

- 세 경로 응답: `{ status, appMode, pendingMode, pendingModeAt, appModeAt }`.
- 예약 적용은 읽을 때 한다: `/sync` · `/mode` · `/mode/reserve` 를 처리하기 전에 `pendingModeAt <= 지금` 이면 일반으로 바꾸고 예약을 지운다.
- 바뀐 게 있을 때만 다른 기기에 `COUNT_UPDATED`.

---

## 15. 알림 보내기에 메시지 (12/5)

`POST /groups/{gid}/nudge  { targetId, message? }`
- `message`: 선택. 앞뒤 공백을 지운 뒤 1~30자 (이모지도 1자). 넘으면 400 `메시지는 30자까지 보낼 수 있어요`, 글자가 아니면 400. 비어 있으면 없는 것으로 본다.
- 보낼 수 있는 조건(대상이 시간당 한도를 넘는 중, 같은 사람에게 10분에 한 번)은 그대로. 내용은 검사하지 않는다.
- FCM `NUDGE` data: `title` 은 **보내지 않는다** (앱이 그룹 이름으로 만든다). `senderNickname` 추가, 메시지가 있으면 `message` 추가 (없으면 키 없음). `fromUserId` · `groupId` · `groupName` 은 그대로.
- `body`: 메시지 있을 때 `OO 님이 메시지를 보냈어요 "내용"` / 없을 때 `OO 님이 알림을 보냈어요. 잠깐 쉬어 볼까요?` ("최근 1시간 N개" 는 뺌)
- 409 문구: `지금은 알림을 보낼 수 없어요 (시간당 한도를 넘고 있을 때만)` ("넛지" → "알림")

## 16. 주고받기 전에 한쪽이 그룹을 나갈 때 (12/5 — POINTS_API.md §11-8)

대상은 나가는 사람이 낀 `sold` 선물(팔렸는데 아직 "받았어요" 를 안 누른 것). `received` 는 건드리지 않는다. 계정 삭제로 빠질 때도 같다.

| 나가는 사람 | 처리 |
|---|---|
| 판 사람 | 산 사람의 `savedPoints += price` (환불) → 선물 삭제 → 산 사람에게 FCM `GIFT_REFUNDED` |
| 산 사람 | 선물 삭제 (다시 열지 않는다, 환불 없음) → 판 사람에게 FCM `GIFT_RETURNED` |

- 탈퇴와 한 트랜잭션 (`utils/giftLeave.js`). 걸어 둔 열린 선물 삭제도 같은 트랜잭션.
- 마지막 멤버가 나가 그룹이 사라질 때는 선물을 통째로 지우고 알림은 없다.
- FCM data: `GIFT_REFUNDED` — `giftName`, `ownerNickname`(나간 사람), `price`, `savedPoints`(환불 뒤 적립) / `GIFT_RETURNED` — `giftName`, `buyerNickname`(나간 사람). `title` 은 `그룹이름 · 선물`.
- `ownerLeft` 는 더 쓰지 않는다. 잠깐 쓰던 `buyerLeft`(목록에서 숨김)도 삭제로 바뀌었다.
- 이 규칙 전에 한쪽이 나간 채 남아 있던 `sold` 선물은 서버가 켜질 때 그룹마다 한 번 같은 규칙으로 정리한다 (`groups.giftCleanupAt`, 알림 없음).
