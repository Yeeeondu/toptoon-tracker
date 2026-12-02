#!/usr/bin/env python3
"""탑툰챗 4개국 공개 View·Chat 카운터 수집기.

사용법:
    python collector/collect.py            # 오늘(한국 날짜) 아침 수집이 없을 때만 수집
    python collector/collect.py --force    # 무조건 다시 수집해 오늘 값을 교체
    python collector/collect.py --market kr

표준 라이브러리만 사용합니다.
"""
from __future__ import annotations

import argparse
import html
import json
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

KST = timezone(timedelta(hours=9))
ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "site" / "data"

MARKETS = {
    "kr": "https://chat.toptoon.com",
    "tw": "https://chat.toptoon.net",
    "us": "https://chat.global.toptoon.com",
    "jp": "https://chat.toptoon.jp",
}
LANGS = {
    "kr": "ko-KR,ko;q=0.9",
    "tw": "zh-TW,zh;q=0.9",
    "us": "en-US,en;q=0.9",
    "jp": "ja-JP,ja;q=0.9",
}
# 집계 기준: 매일 사이트에 공개된 전체 작품(사이트맵 + 홈·탐색·랭킹에서 찾은 캐릭터·작품, 한 번 본 작품은 계속 추적)
# listed: 그날 홈·탐색·랭킹 페이지에 링크로 걸린 작품(노출 기록용, 합계에는 쓰지 않음)
LISTING_PATHS = ("/", "/explore", "/ranking")
DISCOVERY_PATHS = ("/sitemap.xml", "/", "/explore", "/ranking")

# 이 시각(KST) 이후에 수집된 기록이 있으면 그날은 다시 수집하지 않습니다.
MORNING_HOUR = 7
WORKERS = 6
TIMEOUT = 25
RETRIES = 3
# 직전 수집 작품 수 대비 이 비율 미만으로 성공하면 저장하지 않습니다(사이트 장애 대비).
MIN_SUCCESS_RATIO = 0.6

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"
)

# 상세 페이지 종류(character=캐릭터, content=MULTI, 그 밖의 새 종류도 자동으로 수집·합산)
LINK_RE = re.compile(r"detail/([a-z][a-z0-9_-]*)/(\d+)")
LISTED_RE = re.compile(r"""(?:href=["']?)/detail/([a-z][a-z0-9_-]*)/([0-9]+)""", re.I)
VIEW_RE = re.compile(r'\\?"viewCount\\?":\s*(\d+)')
CHAT_RE = re.compile(r'\\?"chatCount\\?":\s*(\d+)')
TITLE_RE = re.compile(r"<title>(.*?)</title>", re.S)
# 캐릭터의 시나리오(시즌) 목록: 각 시나리오에 "characterId":캐릭터번호,"title" 이 붙습니다.
SCENARIO_RE = r'\\?"characterId\\?":\s*{id}\s*,\s*\\?"title\\?"'
# 캐릭터 해시태그(View 숫자 뒤에 오는 캐릭터 본인의 태그 목록)
TAGS_RE = re.compile(r'\\?"hashtags\\?":\s*\[(.*?)\]', re.S)
# 일본 캐릭터 유형: 태그로 구분합니다. 앞에서부터 먼저 맞는 유형으로 봅니다.
#   live 실사(버추얼 휴먼)  : 'TOPTOONチャットオリジナル実写'
#   original 탑툰챗 오리지널: 'TOPTOONチャットオリジナル', '韓国TOPTOONオリジナル'
#   creator 크리에이터 제작 : 'クリエーター'
#   source 원작 기반(그 외)  : 웹툰·웹소설 원작 등
TYPED_MARKETS = {"jp"}


# 알려진 유형 표시 태그. 이 밖에 '구분 태그'처럼 보이는 새 태그가 붙으면 "new:태그" 유형으로 따로 셉니다.
KNOWN_LABELS = {
    "TOPTOONチャットオリジナル実写": "live",
    "TOPTOONチャットオリジナル": "original",
    "韓国TOPTOONオリジナル": "original",
    "クリエーター": "creator",
}
LABEL_HINT_RE = re.compile(r"オリジナル|実写|クリエーター|バーチャル|VTuber|コラボ|公式|AIアイドル|ライバー", re.I)
TAG_RE = re.compile(r'\\?"((?:[^"\\]|\\u[0-9a-fA-F]{4})*)\\?"')


def char_type(page: str) -> str:
    v = VIEW_RE.search(page)
    m = TAGS_RE.search(page, v.start() if v else 0)
    tags = [t for t in TAG_RE.findall(m.group(1))] if m else []
    for t in tags:                      # 1) 알려진 유형 태그
        if t in KNOWN_LABELS:
            return KNOWN_LABELS[t]
    for t in tags:                      # 2) 처음 보는 구분 태그 → 새 유형
        if LABEL_HINT_RE.search(t):
            return "new:" + t
    return "source"                     # 3) 그 외(웹툰·웹소설 원작 등)
# 제목 "이름 AI 채팅 | ..." 에서 이름만 남깁니다(국가별 표기 포함).
TITLE_TAIL_RE = re.compile(r"\s*AI\s?(채팅|聊天|Chat|チャット).*$", re.S)


def log(msg: str) -> None:
    print(msg, flush=True)


def fetch(url: str, lang: str = "ko-KR,ko;q=0.9") -> str:
    last: Exception | None = None
    for attempt in range(RETRIES):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": lang})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
                return res.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            last = exc
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"{url}: {last}")


def parse_detail(page: str, kind: str = "", item_id: str = "") -> tuple[str, int, int, int | None] | None:
    """상세 페이지 HTML에서 (이름, View, Chat, 시나리오 수)를 뽑습니다. 못 찾으면 None.
    시나리오 수는 캐릭터만 셉니다(MULTI는 None)."""
    v = VIEW_RE.search(page)
    c = CHAT_RE.search(page)
    if not v or not c:
        return None
    name = ""
    t = TITLE_RE.search(page)
    if t:
        name = TITLE_TAIL_RE.sub("", html.unescape(t.group(1))).strip()
    scenarios = None
    if kind == "character" and item_id:
        scenarios = len(re.findall(SCENARIO_RE.replace("{id}", item_id), page))
    return name, int(v.group(1)), int(c.group(1)), scenarios


def discover(base: str, lang: str) -> tuple[set[str], set[str]]:
    """(전체 작품, 그날 홈·탐색·랭킹에 링크로 걸린 작품)을 돌려줍니다."""
    found: set[str] = set()
    listed: set[str] = set()
    for path in DISCOVERY_PATHS:
        try:
            page = fetch(base + path, lang)
        except RuntimeError as exc:
            log(f"  목록 페이지 실패 {path}: {exc}")
            continue
        found.update(f"{k}:{i}" for k, i in LINK_RE.findall(page))
        if path in LISTING_PATHS:
            listed.update(f"{k}:{i}" for k, i in LISTED_RE.findall(page))
    return found, listed


def load(market: str) -> dict:
    path = DATA_DIR / f"{market}.json"
    if path.exists():
        return json.loads(path.read_text("utf-8"))
    return {"market": market, "source": MARKETS[market], "days": []}


def save(market: str, data: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    # 다른 사이트에서 가져온 과거 기록은 쓰지 않습니다(직접 수집한 날만 보관).
    data["days"] = [d for d in data["days"] if not d.get("imported")]
    data["days"].sort(key=lambda d: d["date"])
    data["updated_at"] = datetime.now(KST).isoformat(timespec="seconds")
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    (DATA_DIR / f"{market}.json").write_text(text, "utf-8")


MIN_GAP_HOURS = 12  # 직전 수집과 최소 이만큼은 떨어져야 새로 수집


def already_done(data: dict, today: str) -> bool:
    for day in data["days"]:
        if day["date"] == today and not day.get("imported"):
            captured = datetime.fromisoformat(day["captured_at"])
            if captured.astimezone(KST).hour >= MORNING_HOUR:
                return True
    return False


def collect_market(market: str, force: bool) -> bool:
    base = MARKETS[market]
    data = load(market)
    now = datetime.now(KST)
    today = now.strftime("%Y-%m-%d")
    if not force and already_done(data, today):
        log(f"[{market}] 오늘 아침 수집이 이미 있어 건너뜁니다.")
        return True
    # GitHub 예약 실행이 크게 밀려 직전 수집 직후(예: 자정 무렵)에 돌면 하루치 간격이 너무 짧아집니다.
    # 직전 수집이 MIN_GAP_HOURS 안이면 건너뛰고 다음 회차를 기다립니다.
    own = [d for d in data["days"] if not d.get("imported")]
    if not force and own:
        gap = (now - datetime.fromisoformat(own[-1]["captured_at"])).total_seconds() / 3600
        if gap < MIN_GAP_HOURS:
            log(f"[{market}] 직전 수집이 {gap:.1f}시간 전이라 건너뜁니다.")
            return True

    lang = LANGS[market]
    found, listed = discover(base, lang)
    own_days = [d for d in data["days"] if not d.get("imported")]
    prev = own_days[-1]["items"] if own_days else {}
    keys = found | listed | set(prev)  # 한 번 본 작품은 목록에서 빠져도 계속 추적
    if not keys:
        log(f"[{market}] 작품 목록을 찾지 못해 저장하지 않습니다.")
        return False
    log(f"[{market}] 전체 {len(keys)}개 수집 시작 (그날 노출 {len(listed)}개)")

    def work(key: str):
        kind, item_id = key.split(":")
        try:
            page = fetch(f"{base}/detail/{kind}/{item_id}", lang)
            parsed = parse_detail(page, kind, item_id)
            if parsed and kind == "character" and market in TYPED_MARKETS:
                return key, parsed + (char_type(page),)
            return key, parsed
        except RuntimeError:
            return key, None

    items: dict[str, list] = {}
    with ThreadPoolExecutor(WORKERS) as pool:
        for key, parsed in pool.map(work, sorted(keys)):
            if parsed:
                name, view, chat, scenarios = parsed[:4]
                if not name and key in prev:
                    name = prev[key][0]
                items[key] = [name, view, chat] + ([scenarios] if scenarios is not None else []) + list(parsed[4:])

    expected = max(10, int(len(prev) * MIN_SUCCESS_RATIO))
    if len(items) < expected:
        log(f"[{market}] 성공 {len(items)}개로 너무 적어 저장하지 않습니다(기준 {expected}개).")
        return False

    chars = [v for k, v in items.items() if k.startswith("character:")]
    counts = {
        "character": len(chars),                                  # 1:1 대화 가능한 캐릭터
        "scenario": sum(v[3] for v in chars if len(v) > 3),       # 캐릭터별 시나리오(시즌) 합계
        "multi": sum(1 for k in items if k.startswith("content:")),  # 여러 캐릭터 단체 대화(MULTI)
    }
    kinds: dict[str, int] = {}                                    # 종류별 개수(새 종류가 생기면 자동으로 추가)
    for k in items:
        kinds[k.split(":")[0]] = kinds.get(k.split(":")[0], 0) + 1
    counts["kinds"] = kinds
    if market in TYPED_MARKETS:                                   # 캐릭터 유형별 수(일본)
        types: dict[str, int] = {}
        for v in chars:
            if len(v) > 4:
                types[v[4]] = types.get(v[4], 0) + 1
        counts["types"] = types
    data["days"] = [d for d in data["days"] if d["date"] != today]
    data["days"].append({
        "date": today,
        "captured_at": now.isoformat(timespec="seconds"),
        "counts": counts,
        "items": items,
        "listed": sorted(k for k in listed if k in items),
    })
    save(market, data)
    log(f"[{market}] 저장 완료: 캐릭터 {counts['character']}명 · 시나리오 {counts['scenario']}개 · MULTI {counts['multi']}개 (View {sum(v[1] for v in items.values()):,}, "
        f"Chat {sum(v[2] for v in items.values()):,})")
    return True


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="오늘 수집이 있어도 다시 수집")
    ap.add_argument("--market", choices=sorted(MARKETS), help="한 나라만 수집")
    args = ap.parse_args()
    markets = [args.market] if args.market else list(MARKETS)
    ok = True
    for m in markets:
        try:
            ok = collect_market(m, args.force) and ok
        except Exception as exc:  # 한 나라가 실패해도 나머지는 진행
            log(f"[{m}] 오류: {exc}")
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
