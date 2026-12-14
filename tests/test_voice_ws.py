"""
Testes automatizados para a pipeline de voz em nuvem da F.R.Y.I.Vs:
1. core/tts.py: sintetizar_sentenca_bytes_async e sintetizar_sentenca_bytes (em memória, zero I/O de disco).
2. GET /api/audio/senhor (proteção E2EE, geração sob demanda e Cache-Control).
3. WebSocket /ws/voice:
   - Bloqueio E2EE (close code 4423)
   - Handshake ready + ping/pong
   - audio_utterance vazio (turn_done empty=True)
   - audio_utterance plano com streaming de múltiplos audio_chunks
   - audio_utterance cifrado E2EE (AES-256-GCM) com respostas e chunks cifrados
   - barge_in interrompendo síntese de chunks em andamento
"""

from __future__ import annotations

import asyncio
import base64
import sys
import types
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect


def _unlock_client_session(client: TestClient, password: str) -> tuple[str, bytes]:
    from core.e2ee_auth import create_encrypted_unlock_payload, decrypt_aes_gcm

    ch = client.get("/api/auth/e2ee/status")
    assert ch.status_code == 200
    ch_data = ch.json()
    nonce = ch_data["challenge_nonce"]
    unlock_payload, handshake_key, session_key = create_encrypted_unlock_payload(
        password=password,
        server_pubkey_jwk=ch_data["server_pubkey_jwk"],
        challenge_nonce=nonce,
    )
    res = client.post("/api/auth/e2ee/unlock", json=unlock_payload)
    assert res.status_code == 200, res.text
    enc_resp = res.json()["encrypted_response"]
    dec = decrypt_aes_gcm(
        handshake_key,
        enc_resp["iv_b64"],
        enc_resp["ciphertext_b64"],
        aad=nonce.encode("utf-8"),
    )
    return dec["session_token"], session_key


def test_sintetizar_sentenca_bytes_in_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    from core import tts

    captured: list[dict[str, Any]] = []

    class FakeCommunicate:
        def __init__(
            self,
            text: str,
            voice: str,
            rate: str = "+0%",
            pitch: str = "+0Hz",
            volume: str = "+0%",
        ) -> None:
            captured.append(
                {
                    "text": text,
                    "voice": voice,
                    "rate": rate,
                    "pitch": pitch,
                    "volume": volume,
                }
            )

        async def stream(self):
            yield {"type": "WordBoundary", "text": "ola"}
            yield {"type": "audio", "data": b"ID3CHUNK1"}
            yield {"type": "audio", "data": b"CHUNK2MP3"}

    fake_edge = types.SimpleNamespace(Communicate=FakeCommunicate)
    monkeypatch.setitem(sys.modules, "edge_tts", fake_edge)
    monkeypatch.setenv("EDGE_TTS_VOICE", "pt-BR-FranciscaNeural")
    monkeypatch.setenv("EDGE_TTS_RATE", "+6%")
    monkeypatch.setenv("EDGE_TTS_PITCH", "+1Hz")

    raw_async = asyncio.run(
        tts.sintetizar_sentenca_bytes_async("Olá F.R.Y.I.Vs, temperatura em 25°C com E2EE!")
    )
    assert raw_async == b"ID3CHUNK1CHUNK2MP3"
    assert len(captured) == 1
    assert captured[0]["voice"] == "pt-BR-FranciscaNeural"
    assert captured[0]["rate"] == "+6%"
    assert captured[0]["pitch"] == "+1Hz"
    assert "Frayvis" in captured[0]["text"]
    assert "25 graus Celsius" in captured[0]["text"]
    assert "criptografia ponta a ponta" in captured[0]["text"]

    # Vozes fora de português (ex.: fr-FR ou en-US) são bloqueadas para garantir fala apenas em pt-BR
    monkeypatch.setenv("EDGE_TTS_VOICE", "fr-FR-VivienneMultilingualNeural")
    monkeypatch.setenv("EDGE_TTS_VOICE_EN", "en-US-JennyNeural")
    assert tts._obter_parametros_edge()[:2] == ("pt-BR-FranciscaNeural", "pt-BR-FranciscaNeural")
    assert asyncio.run(tts.sintetizar_sentenca_bytes_async("Teste em português")) == b"ID3CHUNK1CHUNK2MP3"
    assert captured[-1]["voice"] == "pt-BR-FranciscaNeural"

    raw_sync = tts.sintetizar_sentenca_bytes("Teste síncrono")
    assert raw_sync == b"ID3CHUNK1CHUNK2MP3"
    assert tts.sintetizar_sentenca_bytes("   ") == b""


def test_api_audio_senhor_on_demand_and_e2ee(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from core import e2ee_auth
    import server

    pw = "Fryivs#Senhor2026"
    pw_hash = e2ee_auth.hash_password(pw, iterations=100_000)
    monkeypatch.setenv("FRYIVS_MODE", "web")
    monkeypatch.setenv("FRYIVS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("FRYIVS_REQUIRE_E2EE_PASSWORD", "true")
    monkeypatch.setenv("FRYIVS_VOICE_PASSWORD_HASH", pw_hash)
    monkeypatch.delenv("FRYIVS_VOICE_PASSWORD", raising=False)
    e2ee_auth.reset_e2ee_state(lock_enforcement=True)

    # Evita fallback para audio_cache/senhor_ack.mp3 do repositório local
    orig_exists = server.os.path.exists
    repo_ack = server.os.path.join(server.os.path.dirname(server.__file__), "audio_cache", "senhor_ack.mp3")
    monkeypatch.setattr(
        server.os.path,
        "exists",
        lambda p: False if str(p) == repo_ack else orig_exists(p),
    )

    calls: list[tuple[str, str]] = []

    def _fake_falar(texto: str, output_path: str = "resposta.mp3") -> str:
        calls.append((texto, output_path))
        p = Path(output_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"ID3SENHOR_ACK_AUDIO_BYTES")
        return str(p)

    monkeypatch.setattr(server, "falar", _fake_falar)

    client = TestClient(server.app)

    # Sem sessão -> 423
    r_locked = client.get("/api/audio/senhor")
    assert r_locked.status_code == 423

    # Com sessão E2EE válida -> gera sob demanda e retorna Cache-Control
    token, _ = _unlock_client_session(client, pw)
    headers = {"X-E2EE-Session": token}
    r_ok = client.get("/api/audio/senhor", headers=headers)
    assert r_ok.status_code == 200
    assert r_ok.content == b"ID3SENHOR_ACK_AUDIO_BYTES"
    assert r_ok.headers.get("cache-control") == "private, max-age=86400"
    assert len(calls) == 1
    assert calls[0][0] == "Senhor?"
    assert (tmp_path / "audio_cache" / "senhor_ack.mp3").exists()

    # Segunda chamada serve direto do cache sem chamar falar() novamente
    r_cached = client.get("/api/audio/senhor", headers=headers)
    assert r_cached.status_code == 200
    assert r_cached.content == b"ID3SENHOR_ACK_AUDIO_BYTES"
    assert len(calls) == 1

    e2ee_auth.reset_e2ee_state(lock_enforcement=None)


def test_ws_voice_e2ee_lock_4423(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from core import e2ee_auth
    import server

    pw = "Fryivs#WsLock2026"
    pw_hash = e2ee_auth.hash_password(pw, iterations=100_000)
    monkeypatch.setenv("FRYIVS_MODE", "web")
    monkeypatch.setenv("FRYIVS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("FRYIVS_REQUIRE_E2EE_PASSWORD", "true")
    monkeypatch.setenv("FRYIVS_VOICE_PASSWORD_HASH", pw_hash)
    monkeypatch.delenv("FRYIVS_VOICE_PASSWORD", raising=False)
    e2ee_auth.reset_e2ee_state(lock_enforcement=True)

    client = TestClient(server.app)
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws/voice"):
            pass
    assert exc_info.value.code == 4423

    e2ee_auth.reset_e2ee_state(lock_enforcement=None)


def test_ws_voice_ping_empty_and_plain_streaming(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from core import e2ee_auth
    import server

    monkeypatch.setenv("FRYIVS_MODE", "web")
    monkeypatch.setenv("FRYIVS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("FRYIVS_REQUIRE_E2EE_PASSWORD", "false")
    e2ee_auth.reset_e2ee_state(lock_enforcement=False)

    transcripts = iter(["", "resumo completo dos sistemas"])
    monkeypatch.setattr(
        server,
        "transcribe_audio_gemini",
        lambda raw, mime_type="audio/wav": next(transcripts),
    )

    long_reply = (
        "Todos os módulos operacionais da nuvem estão estáveis e respondendo normalmente, senhor. "
        "A memória semântica está sincronizada com o banco vetorial em tempo real. "
        "Deseja iniciar a próxima análise imediatamente?"
    )
    monkeypatch.setattr(
        server,
        "ask_fryvis",
        lambda **kwargs: (long_reply, ["check_status"]),
    )

    async def _fake_synth(sent: str) -> bytes:
        return f"MP3:{sent[:12]}".encode("utf-8")

    monkeypatch.setattr(server, "sintetizar_sentenca_bytes_async", _fake_synth)

    client = TestClient(server.app)
    audio_b64 = base64.b64encode(b"RIFF_FAKE_WAV_BYTES" * 10).decode("ascii")

    with client.websocket_connect("/ws/voice") as ws:
        ready = ws.receive_json()
        assert ready == {"type": "ready", "mode": "web"}

        # ping -> pong
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}

        # transcrição vazia -> turn_done empty=True
        ws.send_json(
            {
                "type": "audio_utterance",
                "audio_b64": audio_b64,
                "mime_type": "audio/wav",
                "profile": "fryvis_1.0",
                "provider": "gemini",
            }
        )
        done_empty = ws.receive_json()
        assert done_empty == {"type": "turn_done", "cancelled": False, "empty": True}

        # audio_utterance plano com múltiplos chunks
        ws.send_json(
            {
                "type": "audio_utterance",
                "audio_b64": audio_b64,
                "mime_type": "audio/wav",
                "profile": "fryvis_1.0",
                "provider": "gemini",
            }
        )
        msg_tr = ws.receive_json()
        assert msg_tr == {"type": "transcription", "text": "resumo completo dos sistemas"}

        msg_resp = ws.receive_json()
        assert msg_resp["type"] == "chat_response"
        assert msg_resp["response"] == long_reply
        assert msg_resp["tools_executed"] == ["check_status"]

        chunks: list[dict[str, Any]] = []
        while True:
            ev = ws.receive_json()
            if ev["type"] == "audio_chunk":
                chunks.append(ev)
            elif ev["type"] == "turn_done":
                assert ev["cancelled"] is False
                break
            else:
                pytest.fail(f"Evento inesperado: {ev}")

        assert len(chunks) >= 2
        for idx, ch in enumerate(chunks):
            assert ch["index"] == idx
            assert ch["total"] == len(chunks)
            assert ch["mime_type"] == "audio/mpeg"
            assert base64.b64decode(ch["audio_b64"]).startswith(b"MP3:")


def test_ws_voice_e2ee_encrypted_streaming(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from core import e2ee_auth
    import server

    pw = "Fryivs#WsE2EE2026"
    pw_hash = e2ee_auth.hash_password(pw, iterations=100_000)
    monkeypatch.setenv("FRYIVS_MODE", "web")
    monkeypatch.setenv("FRYIVS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("FRYIVS_REQUIRE_E2EE_PASSWORD", "true")
    monkeypatch.setenv("FRYIVS_VOICE_PASSWORD_HASH", pw_hash)
    monkeypatch.delenv("FRYIVS_VOICE_PASSWORD", raising=False)
    e2ee_auth.reset_e2ee_state(lock_enforcement=True)

    monkeypatch.setattr(
        server,
        "transcribe_audio_gemini",
        lambda raw, mime_type="audio/wav": "relatorio confidencial",
    )
    long_reply = (
        "Relatório confidencial descriptografado com segurança total, senhor. "
        "Todos os canais de comunicação permanecem protegidos por AES-256-GCM."
    )
    monkeypatch.setattr(
        server,
        "ask_fryvis",
        lambda **kwargs: (long_reply, []),
    )

    async def _fake_synth(sent: str) -> bytes:
        return f"ENC_MP3:{sent[:10]}".encode("utf-8")

    monkeypatch.setattr(server, "sintetizar_sentenca_bytes_async", _fake_synth)

    client = TestClient(server.app)
    session_token, session_key = _unlock_client_session(client, pw)

    audio_b64 = base64.b64encode(b"SECRET_WAV_PAYLOAD" * 8).decode("ascii")
    enc_utterance = e2ee_auth.encrypt_aes_gcm(
        session_key,
        {
            "audio_b64": audio_b64,
            "mime_type": "audio/wav",
            "profile": "fryvis_1.0",
            "provider": "gemini",
        },
        aad=e2ee_auth.CHAT_AAD,
    )

    with client.websocket_connect(f"/ws/voice?e2ee_token={session_token}") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"

        ws.send_json({"type": "audio_utterance", "e2ee": enc_utterance})

        msg_tr = ws.receive_json()
        assert msg_tr["type"] == "transcription"
        assert msg_tr["encrypted"] is True
        dec_tr = e2ee_auth.decrypt_aes_gcm(
            session_key,
            msg_tr["e2ee"]["iv_b64"],
            msg_tr["e2ee"]["ciphertext_b64"],
            aad=e2ee_auth.CHAT_AAD,
        )
        assert dec_tr == {"text": "relatorio confidencial"}

        msg_resp = ws.receive_json()
        assert msg_resp["type"] == "chat_response"
        assert msg_resp["encrypted"] is True
        dec_resp = e2ee_auth.decrypt_aes_gcm(
            session_key,
            msg_resp["e2ee"]["iv_b64"],
            msg_resp["e2ee"]["ciphertext_b64"],
            aad=e2ee_auth.CHAT_AAD,
        )
        assert dec_resp["response"] == long_reply
        assert dec_resp["tools_executed"] == []

        dec_chunks: list[dict[str, Any]] = []
        while True:
            ev = ws.receive_json()
            if ev["type"] == "audio_chunk":
                assert ev["encrypted"] is True
                dec_c = e2ee_auth.decrypt_aes_gcm(
                    session_key,
                    ev["e2ee"]["iv_b64"],
                    ev["e2ee"]["ciphertext_b64"],
                    aad=e2ee_auth.CHAT_AAD,
                )
                dec_chunks.append(dec_c)
            elif ev["type"] == "turn_done":
                assert ev["cancelled"] is False
                break

        assert len(dec_chunks) >= 2
        assert base64.b64decode(dec_chunks[0]["audio_b64"]).startswith(b"ENC_MP3:")

    e2ee_auth.reset_e2ee_state(lock_enforcement=None)


def test_ws_voice_barge_in_cancels_streaming(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from core import e2ee_auth
    import server

    monkeypatch.setenv("FRYIVS_MODE", "web")
    monkeypatch.setenv("FRYIVS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("FRYIVS_REQUIRE_E2EE_PASSWORD", "false")
    e2ee_auth.reset_e2ee_state(lock_enforcement=False)

    monkeypatch.setattr(
        server,
        "transcribe_audio_gemini",
        lambda raw, mime_type="audio/wav": "fale um texto bem longo",
    )
    long_reply = (
        "Primeira sentença completa para testar o streaming de áudio contínuo na nuvem. "
        "Segunda sentença longa que deve demorar para permitir a interrupção pelo usuário. "
        "Terceira sentença longa que nunca deve chegar a ser enviada após o barge-in."
    )
    monkeypatch.setattr(
        server,
        "ask_fryvis",
        lambda **kwargs: (long_reply, []),
    )

    synth_count = 0

    async def _slow_synth(sent: str) -> bytes:
        nonlocal synth_count
        synth_count += 1
        if synth_count == 1:
            return b"MP3_FIRST_CHUNK"
        await asyncio.sleep(0.35)
        return b"MP3_LATE_CHUNK"

    monkeypatch.setattr(server, "sintetizar_sentenca_bytes_async", _slow_synth)

    client = TestClient(server.app)
    audio_b64 = base64.b64encode(b"WAV_BARGE_IN" * 8).decode("ascii")

    with client.websocket_connect("/ws/voice") as ws:
        assert ws.receive_json()["type"] == "ready"

        ws.send_json(
            {
                "type": "audio_utterance",
                "audio_b64": audio_b64,
                "mime_type": "audio/wav",
            }
        )

        assert ws.receive_json()["type"] == "transcription"
        assert ws.receive_json()["type"] == "chat_response"
        first_chunk = ws.receive_json()
        assert first_chunk["type"] == "audio_chunk"
        assert first_chunk["index"] == 0
        assert first_chunk["total"] >= 3

        # Usuário interrompe falando / acionando barge_in durante a 2ª sentença
        ws.send_json({"type": "barge_in"})

        seen_ack = False
        seen_turn_done = False
        extra_chunks = 0
        for _ in range(10):
            ev = ws.receive_json()
            if ev["type"] == "barge_in_ack":
                seen_ack = True
            elif ev["type"] == "audio_chunk":
                extra_chunks += 1
            elif ev["type"] == "turn_done":
                assert ev["cancelled"] is True
                seen_turn_done = True
            if seen_ack and seen_turn_done:
                break

        assert seen_ack is True
        assert seen_turn_done is True
        assert extra_chunks == 0
