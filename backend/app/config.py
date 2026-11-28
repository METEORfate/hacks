import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


def _as_bool(name: str) -> bool:
    return os.getenv(name, "0").strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    api_key: str
    api_key_backup: str
    base_url: str
    model: str
    timeout_seconds: float
    mock: bool


settings = Settings(
    api_key=os.getenv("LLM_API_KEY", "").strip(),
    api_key_backup=os.getenv("LLM_API_KEY_BACKUP", "").strip(),
    base_url=os.getenv("LLM_BASE_URL", "https://api.deepseek.com/v1").strip().rstrip("/"),
    model=os.getenv("LLM_MODEL", "deepseek-chat").strip(),
    timeout_seconds=float(os.getenv("LLM_TIMEOUT_SECONDS", "8")),
    mock=_as_bool("LLM_MOCK"),
)
