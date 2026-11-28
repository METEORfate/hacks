import json
import logging

import httpx

from .config import settings
from .persona import SYSTEM_PROMPT
from .poems import POEMS_BY_ID
from .schemas import ChatMessage

logger = logging.getLogger(__name__)


class ModelUnavailable(RuntimeError):
    """模型不可用：无 Key、超时、限流重试后仍失败、返回内容不可解析。"""


def build_messages(history: list[ChatMessage], message: str) -> list[dict]:
    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    for item in history[-12:]:
        messages.append({"role": item.role, "content": item.content})
    messages.append({"role": "user", "content": message})
    return messages


def _strip_fence(text: str) -> str:
    text = text.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[1] if "\n" in text else ""
        if text.rstrip().endswith("```"):
            text = text.rstrip()[:-3]
    return text.strip()


def parse_reply(raw: str) -> dict:
    text = _strip_fence(raw)
    data = None
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start != -1 and end > start:
            try:
                data = json.loads(text[start : end + 1])
            except json.JSONDecodeError:
                data = None

    if not isinstance(data, dict):
        reply = text[:300].strip()
        if not reply:
            raise ValueError("empty model reply")
        return {"reply": reply, "source_id": None}

    reply = str(data.get("reply", "")).strip()
    if not reply:
        raise ValueError("empty model reply")
    source_id = data.get("source_id")
    if source_id not in POEMS_BY_ID:
        source_id = None
    return {"reply": reply[:300], "source_id": source_id}


_MOCK_RULES = [
    (("没听见", "未听见", "没听到", "听不清"),
     "君既未听见，那便只写看得真切的。她的鞋尖，湿到何处？", "maowu_pochu"),
    (("鞋",),
     "鞋尖湿到何处？是刚沾的，还是走了很远才湿？", "maowu_pochu"),
    (("听见", "声音", "响", "听"),
     "那声音是急是缓？可曾停了又起？", "chunye_xiyu"),
    (("水", "雨", "湿", "积水"),
     "水后来往哪儿去了？你站在何处看的？", "maowu_pochu"),
    (("食堂", "阿姨", "老人", "师傅", "环卫"),
     "她推水时，可曾抬头？手上拿的是什么？", "maowu_pochu"),
    (("花", "树", "叶", "草"),
     "那花在风里可曾动？你离它几步远？", "jiangpan_duobu"),
    (("猫", "狗", "鸟", "雀"),
     "它出声时，你在做什么？声音从哪个方向来？", "jueju"),
    (("月", "夜", "晚课", "灯"),
     "那是几时？月光或灯光落在何处？", "yueye_huai"),
    (("家", "故乡", "想家", "妈妈", "爸"),
     "故乡此刻是什么时辰？你最先想起哪一样气味？", "yueye_huai"),
    (("考试", "焦虑", "忙", "累", "压力", "迷茫"),
     "君所忧者，是眼前这一场，还是更远的事？", "denggao"),
    (("笑", "高兴", "朋友", "同学"),
     "当时还有谁在场？他先说了什么？", "jiangnan_lijiunian"),
]


def _mock_reply(history: list[ChatMessage], message: str) -> dict:
    for keywords, reply, source_id in _MOCK_RULES:
        if any(keyword in message for keyword in keywords):
            return {"reply": reply, "source_id": source_id}
    return {
        "reply": "君且慢说——你最先看见的是哪一样，当时站在何处？",
        "source_id": None,
    }


async def complete(history: list[ChatMessage], message: str) -> dict:
    if settings.mock:
        return _mock_reply(history, message)

    keys = [key for key in (settings.api_key, settings.api_key_backup) if key]
    if not keys:
        raise ModelUnavailable("no api key configured")

    payload = {
        "model": settings.model,
        "messages": build_messages(history, message),
        "temperature": 0.7,
        "max_tokens": 220,
    }
    timeout = httpx.Timeout(settings.timeout_seconds, connect=3.0)

    for index, key in enumerate(keys):
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                response = await client.post(
                    f"{settings.base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {key}"},
                    json=payload,
                )
        except httpx.TimeoutException as exc:
            logger.warning("model timeout after %ss", settings.timeout_seconds)
            raise ModelUnavailable("timeout") from exc
        except httpx.HTTPError as exc:
            logger.warning("model request failed: %s", exc)
            raise ModelUnavailable("request failed") from exc

        has_backup = index == 0 and len(keys) > 1
        if response.status_code == 429 and has_backup:
            logger.warning("model rate limited, retrying with backup key")
            continue
        if response.status_code >= 500 and has_backup:
            logger.warning("model %s, retrying with backup key", response.status_code)
            continue
        if response.status_code >= 400:
            logger.warning("model error %s: %s", response.status_code, response.text[:300])
            raise ModelUnavailable(f"http {response.status_code}")

        try:
            content = response.json()["choices"][0]["message"]["content"]
            return parse_reply(content)
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            logger.warning("bad model payload: %s", exc)
            raise ModelUnavailable("bad payload") from exc

    raise ModelUnavailable("all keys failed")
