from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .config import settings
from .llm import ModelUnavailable, complete
from .poems import POEMS_BY_ID
from .schemas import ChatRequest, ChatResponse, Source

ERROR_TEXT = "暂时收不到回信，请重试"

app = FastAPI(title="草堂来信 · AI 杜甫", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RequestValidationError)
async def handle_validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(status_code=400, content={"error": ERROR_TEXT})


@app.get("/health")
async def health() -> dict:
    return {
        "status": "ok",
        "model_configured": bool(settings.api_key),
        "mock": settings.mock,
        "model": settings.model,
    }


@app.post("/api/chat", response_model=ChatResponse)
async def chat(payload: ChatRequest):
    message = payload.message.strip()
    if not message:
        return JSONResponse(status_code=400, content={"error": ERROR_TEXT})

    try:
        result = await complete(payload.history, message)
    except ModelUnavailable:
        return JSONResponse(status_code=503, content={"error": ERROR_TEXT})

    poem = POEMS_BY_ID.get(result["source_id"])
    source = (
        Source(title=poem["title"], author=poem["author"], quote=poem["quote"])
        if poem
        else None
    )
    return ChatResponse(reply=result["reply"], source=source)
