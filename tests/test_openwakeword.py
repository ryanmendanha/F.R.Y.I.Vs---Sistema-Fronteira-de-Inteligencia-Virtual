"""
Testes de integração do motor `openWakeWord` (https://github.com/dscripka/openWakeWord)
com o modelo customizado `models/openwakeword/fryivs.onnx` e `VoiceDaemon`.
"""

from pathlib import Path

import numpy as np
import pytest
from faster_whisper.audio import decode_audio

from core.openwakeword_detector import (
    DEFAULT_OWW_THRESHOLD,
    DEFAULT_VAD_THRESHOLD,
    FRYIVS_ONNX_PATH,
    FRYIVS_VERIFIER_PATH,
    OpenWakeWordDetector,
    garantir_modelos_openwakeword,
)
from core.stt import CHUNK_SIZE, SAMPLE_RATE
from core.voice_daemon import VoiceDaemon
from scripts.train_fryivs_openwakeword import extrair_segmentos_voz_m4a

VOZ_M4A = Path(__file__).resolve().parents[1] / "voz-capta" / "voz.m4a"


class TestOpenWakeWordEngine:
    """Valida o modelo ONNX do openWakeWord, o verificador de voz e a integração com o VoiceDaemon."""

    def test_modelos_openwakeword_presentes_e_carregados(self):
        assert garantir_modelos_openwakeword() is True
        assert FRYIVS_ONNX_PATH.exists()
        assert FRYIVS_VERIFIER_PATH.exists()

        detector = OpenWakeWordDetector()
        assert detector.disponivel is True
        st = detector.status()
        assert st["engine"] == "openWakeWord (ONNX)"
        assert st["available"] is True
        assert st["verifier_enabled"] is True

    @pytest.mark.skipif(not VOZ_M4A.exists(), reason="Arquivo voz-capta/voz.m4a não encontrado")
    def test_openwakeword_detecta_5_de_5_no_audio_real_voz_m4a(self):
        detector = OpenWakeWordDetector(threshold=0.55)
        audio = decode_audio(str(VOZ_M4A), sampling_rate=SAMPLE_RATE).astype(np.float32)
        segmentos = extrair_segmentos_voz_m4a(audio)
        assert len(segmentos) == 5

        scores = []
        detectados = 0
        for seg in segmentos:
            ok, score = detector.detectar_em_segmento(seg)
            scores.append(round(score, 4))
            if ok:
                detectados += 1

        assert detectados == 5, f"Esperado 5/5 pelo openWakeWord em voz.m4a, obtido {detectados}/5 (scores={scores})"

    def test_openwakeword_rejeita_silencio_e_ruido_ambiente(self):
        detector = OpenWakeWordDetector(threshold=0.55)
        rng = np.random.default_rng(123)

        ok_sil, score_sil = detector.detectar_em_segmento(np.zeros(SAMPLE_RATE, dtype=np.float32))
        assert not ok_sil and score_sil < 0.25

        for amp in (0.005, 0.02, 0.05):
            ruido = rng.normal(0.0, amp, SAMPLE_RATE).astype(np.float32)
            ok_r, score_r = detector.detectar_em_segmento(ruido)
            assert not ok_r, f"Falso positivo do openWakeWord em ruído amp={amp}: score={score_r}"

    @pytest.mark.skipif(not VOZ_M4A.exists(), reason="Arquivo voz-capta/voz.m4a não encontrado")
    def test_voice_daemon_com_openwakeword_acorda_com_voz_real_e_liga_microfone(self):
        detector = OpenWakeWordDetector(threshold=0.55)
        senhor_tocado = []
        comandos = []

        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "Frives",
            transcrever_cmd_fn=lambda _a: "abra o primeiro link",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos.append(cmd),
            tocando_fn=lambda: False,
            oww_detector=detector,
            usar_openwakeword=True,
        )

        audio = decode_audio(str(VOZ_M4A), sampling_rate=SAMPLE_RATE).astype(np.float32)
        seg_voz = extrair_segmentos_voz_m4a(audio)[0]

        stream_audio = np.concatenate([
            np.zeros(CHUNK_SIZE * 5, dtype=np.float32),
            seg_voz,
            np.zeros(CHUNK_SIZE * 6, dtype=np.float32),
        ])
        for idx in range(0, len(stream_audio) - CHUNK_SIZE + 1, CHUNK_SIZE):
            daemon.processar_chunk(stream_audio[idx : idx + CHUNK_SIZE])

        assert len(senhor_tocado) == 1
        assert daemon.estado == "OUVINDO_PEDIDO"

        for _ in range(6):
            daemon.processar_chunk(np.full(CHUNK_SIZE, 0.15, dtype=np.float32))
        for _ in range(8):
            daemon.processar_chunk(np.zeros(CHUNK_SIZE, dtype=np.float32))

        assert comandos == ["abra o primeiro link"]
        assert daemon.estado == "DORMINDO"

    @pytest.mark.skipif(not VOZ_M4A.exists(), reason="Arquivo voz-capta/voz.m4a não encontrado")
    def test_openwakeword_streaming_sem_corte_de_cauda(self):
        assert DEFAULT_OWW_THRESHOLD == 0.50
        assert DEFAULT_VAD_THRESHOLD == 0.0

        detector = OpenWakeWordDetector()
        assert detector.threshold == 0.50
        assert detector.vad_threshold == 0.0
        assert getattr(detector._oww_model, "vad_threshold", None) == 0.0
        assert getattr(detector._oww_model, "custom_verifier_threshold", None) == pytest.approx(0.10)

        audio = decode_audio(str(VOZ_M4A), sampling_rate=SAMPLE_RATE).astype(np.float32)
        segmentos = extrair_segmentos_voz_m4a(audio)
        assert len(segmentos) == 5

        streaming_hits = 0
        picos = []
        for seg in segmentos:
            detector.reset()
            stream = np.concatenate([
                np.zeros(CHUNK_SIZE * 5, dtype=np.float32),
                seg,
                np.zeros(CHUNK_SIZE * 6, dtype=np.float32),
            ])
            ativou_seg = False
            max_s = 0.0
            for idx in range(0, len(stream) - CHUNK_SIZE + 1, CHUNK_SIZE):
                ok, s = detector.processar_chunk(stream[idx : idx + CHUNK_SIZE])
                if s > max_s:
                    max_s = s
                if ok:
                    ativou_seg = True
            picos.append(round(max_s, 4))
            if ativou_seg:
                streaming_hits += 1

        assert streaming_hits == 5, (
            f"Streaming sem corte de cauda deveria detectar 5/5 em voz.m4a, "
            f"obtido {streaming_hits}/5 (picos={picos})"
        )

    def test_openwakeword_parametros_e_streaming_frame_de_cauda(self):
        assert DEFAULT_OWW_THRESHOLD == 0.50
        assert DEFAULT_VAD_THRESHOLD == 0.0

        detector = OpenWakeWordDetector()
        assert detector.disponivel is True
        assert detector.threshold == 0.50
        assert detector.vad_threshold == 0.0
        assert getattr(detector._oww_model, "vad_threshold", None) == 0.0
        assert getattr(detector._oww_model, "custom_verifier_threshold", None) == pytest.approx(0.10)

        # Valida streaming em chunks de 1600 amostras acumulando para frames de 1280 amostras (80ms)
        # incluindo pico 0.99 no frame de cauda silencioso (offset_tail=1280) sem corte de VAD.
        class TailPeakModel:
            def __init__(self) -> None:
                self.frames_seen: list[np.ndarray] = []

            def predict(self, frame: np.ndarray) -> dict[str, float]:
                self.frames_seen.append(frame.copy())
                if len(self.frames_seen) == 5:
                    return {"fryivs": 0.99}
                return {"fryivs": 0.02}

            def reset(self) -> None:
                self.frames_seen.clear()

        detector._oww_model = TailPeakModel()
        detector.reset()

        # 4 chunks de 1600 amostras = 6400 amostras = exatos 5 frames de 1280 amostras
        # (o 5º frame cai integralmente na cauda silenciosa após a fala)
        fala = np.full(CHUNK_SIZE, 0.05, dtype=np.float32)
        cauda_silenciosa = np.zeros(CHUNK_SIZE, dtype=np.float32)
        resultados = [
            detector.processar_chunk(fala),
            detector.processar_chunk(fala),
            detector.processar_chunk(fala),
            detector.processar_chunk(cauda_silenciosa),
        ]

        assert len(detector._oww_model.frames_seen) == 5
        assert len(detector._pcm_remainder) == 0
        assert resultados[-1] == (True, 0.99)
        assert detector.pico_recente == 0.99

