"""
Testes da máquina de estados do `VoiceDaemon` (`core/voice_daemon.py`).
"""

import numpy as np

from core.stt import CHUNK_SIZE
from core.voice_daemon import VoiceDaemon


def _bloco_fala(amplitude: float = 0.15) -> np.ndarray:
    return np.full(CHUNK_SIZE, amplitude, dtype="float32")


def _bloco_silencio() -> np.ndarray:
    return np.zeros(CHUNK_SIZE, dtype="float32")


class TestVoiceDaemonStateMachine:
    """Valida transições de estado, 'Senhor?', execução direta, timeout e half-duplex."""

    def test_fluxo_wake_word_responde_senhor_e_executa_pedido(self):
        senhor_tocado = []
        comandos_executados = []
        eventos_ws = []

        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "Frives",
            transcrever_cmd_fn=lambda _a: "crie uma planilha de vendas",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos_executados.append(cmd),
            notificar_fn=lambda ev: eventos_ws.append(ev),
            tocando_fn=lambda: False,
        )

        assert daemon.estado == "DORMINDO"

        for _ in range(4):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert len(senhor_tocado) == 1
        assert daemon.estado == "OUVINDO_PEDIDO"
        assert any(e.get("type") == "wake_detected" and e.get("response") == "Senhor?" for e in eventos_ws)

        for _ in range(6):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(8):
            daemon.processar_chunk(_bloco_silencio())

        assert comandos_executados == ["crie uma planilha de vendas"]
        assert daemon.estado == "DORMINDO"
        assert daemon.historico_estados == [
            "DORMINDO",
            "VERIFICANDO",
            "SENHOR_Q",
            "OUVINDO_PEDIDO",
            "PROCESSANDO",
            "DORMINDO",
        ]

    def test_fluxo_direto_quando_wake_word_e_pedido_na_mesma_frase(self):
        senhor_tocado = []
        comandos_executados = []

        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "Frives abra o bloco de notas",
            transcrever_cmd_fn=lambda _a: "Frives, abra o bloco de notas",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos_executados.append(cmd),
            tocando_fn=lambda: False,
        )

        for _ in range(5):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert senhor_tocado == []
        assert comandos_executados == ["abra o bloco de notas"]
        assert daemon.estado == "DORMINDO"

    def test_ignora_fala_sem_wake_word(self):
        senhor_tocado = []
        comandos_executados = []

        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "bom dia pessoal tudo certo",
            transcrever_cmd_fn=lambda _a: "bom dia pessoal tudo certo",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos_executados.append(cmd),
            tocando_fn=lambda: False,
        )

        for _ in range(5):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert senhor_tocado == []
        assert comandos_executados == []
        assert daemon.estado == "DORMINDO"

    def test_timeout_em_ouvindo_pedido_retorna_para_dormindo(self):
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "Fraives",
            transcrever_cmd_fn=lambda _a: "",
            tocar_senhor_fn=lambda: None,
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: False,
        )
        daemon.timeout_pedido_chunks = 10

        for _ in range(4):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert daemon.estado == "OUVINDO_PEDIDO"

        for _ in range(10):
            daemon.processar_chunk(_bloco_silencio())

        assert daemon.estado == "DORMINDO"

    def test_half_duplex_ignora_microfone_enquanto_tocando(self):
        transcricoes = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: transcricoes.append(1) or "Frives",
            tocar_senhor_fn=lambda: None,
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: True,
        )

        for _ in range(6):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(6):
            daemon.processar_chunk(_bloco_silencio())

        assert transcricoes == []
        assert daemon.estado == "DORMINDO"

    def test_warmup_startup_ignora_ruido_inicial_sem_dizer_senhor(self):
        senhor_tocado = []
        transcricoes = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: transcricoes.append(1) or "Frives",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: False,
        )
        daemon._warmup_restante = 10

        for _ in range(10):
            daemon.processar_chunk(_bloco_fala(0.25))

        assert daemon._warmup_restante == 0
        assert transcricoes == []
        assert senhor_tocado == []
        assert daemon.estado == "DORMINDO"

    def test_ruido_curto_isolado_nao_aciona_whisper_nem_senhor(self):
        senhor_tocado = []
        transcricoes = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: transcricoes.append(1) or "Frives",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: False,
        )

        daemon.processar_chunk(_bloco_fala(0.15))
        daemon.processar_chunk(_bloco_fala(0.15))
        for _ in range(5):
            daemon.processar_chunk(_bloco_silencio())

        assert transcricoes == []
        assert senhor_tocado == []
        assert daemon.estado == "DORMINDO"

    def test_descarta_alucinacao_repetitiva_whisper_sem_executar(self):
        from core.stt import eh_alucinacao_whisper

        assert eh_alucinacao_whisper("genios genios genios genios genios genios") is True
        assert eh_alucinacao_whisper("frives fraives frives fraives frives frives") is True
        assert eh_alucinacao_whisper(
            "Comandos de voz em português brasileiro para automação de computador, planilhas Excel"
        ) is True
        assert eh_alucinacao_whisper("Abra o Chrome e pesquise sobre Python") is False
        assert eh_alucinacao_whisper("Abra o primeiro link") is False

        comandos_executados = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "Frives",
            transcrever_cmd_fn=lambda _a: "genios genios genios genios genios genios",
            tocar_senhor_fn=lambda: None,
            executar_comando_fn=lambda cmd: comandos_executados.append(cmd),
            tocando_fn=lambda: False,
        )

        for _ in range(4):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())
        assert daemon.estado == "OUVINDO_PEDIDO"

        for _ in range(6):
            daemon.processar_chunk(_bloco_fala())
        for _ in range(8):
            daemon.processar_chunk(_bloco_silencio())

        assert comandos_executados == []
        assert daemon.estado == "DORMINDO"

    def test_calibracao_ruido_realtek_acorda_com_fala_suave_e_fallback_oww(self):
        class FakeOWWDetector:
            disponivel = True

            def __init__(self) -> None:
                self.resets = 0
                self._call = 0

            def processar_chunk(self, chunk: np.ndarray) -> tuple[bool, float]:
                self._call += 1
                rms = float(np.sqrt(np.mean(chunk ** 2)))
                if rms >= 0.015:
                    return True, 0.88
                return False, 0.02

            def detectar_em_segmento(self, _seg: np.ndarray) -> tuple[bool, float]:
                return True, 0.88

            def reset(self) -> None:
                self.resets += 1

        fake_oww = FakeOWWDetector()
        senhor_tocado = []
        comandos_executados = []

        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "",
            transcrever_cmd_fn=lambda _a: "abra a calculadora",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos_executados.append(cmd),
            tocando_fn=lambda: False,
            oww_detector=fake_oww,  # type: ignore[arg-type]
            usar_openwakeword=True,
        )

        assert daemon.limiar_rms == 0.020
        daemon._warmup_restante = 6
        for _ in range(12):
            daemon.processar_chunk(_bloco_fala(0.0014))

        assert daemon.limiar_rms == 0.015
        assert daemon.estado == "DORMINDO"

        # Fala suave (0.018 RMS) onde Whisper retorna "" mas openWakeWord confirma (0.88 >= 0.55)
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.018))
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.0014))

        assert len(senhor_tocado) == 1
        assert fake_oww.resets >= 1
        assert daemon.estado == "OUVINDO_PEDIDO"

        # Pedido subsequente suave (> limiar_rms * 0.85 = 0.01275) com 4 chunks (min_pedido_chunks = 4)
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.014))
        for _ in range(8):
            daemon.processar_chunk(_bloco_fala(0.0014))

        assert comandos_executados == ["abra a calculadora"]
        assert daemon.estado == "DORMINDO"

    def test_oww_streaming_inicia_captura_mesmo_abaixo_do_limiar_rms(self):
        class SoftOWWDetector:
            disponivel = True

            def __init__(self) -> None:
                self.triggered = False

            def processar_chunk(self, chunk: np.ndarray) -> tuple[bool, float]:
                rms = float(np.sqrt(np.mean(chunk ** 2)))
                if rms >= 0.010:
                    self._hits += 1
                    # Dispara apenas no 5º chunk (simulando pico no fim da palavra)
                    if self._hits == 5 and not self.triggered:
                        self.triggered = True
                        return True, 0.91
                return False, 0.01

            def detectar_em_segmento(self, _seg: np.ndarray) -> tuple[bool, float]:
                return False, 0.01

            def reset(self) -> None:
                pass

        detector = SoftOWWDetector()
        detector._hits = 0
        senhor_tocado = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: "",
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: False,
            oww_detector=detector,  # type: ignore[arg-type]
            usar_openwakeword=True,
        )
        for _ in range(8):
            daemon.processar_chunk(_bloco_fala(0.0014))

        # 5 chunks de fala suave (0.012 <= limiar_rms=0.015), OWW dispara só no 5º chunk (>= 0.006)
        # -> captura inicia via oww_ativou com voz_ativa=1 e RMS agregado ~0.0085 >= 0.008
        for _ in range(5):
            daemon.processar_chunk(_bloco_fala(0.012))
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.0014))

        assert len(senhor_tocado) == 1
        assert daemon.estado == "OUVINDO_PEDIDO"

    def test_desktop_padrao_desativa_openwakeword_e_usa_whisper_puro(self, monkeypatch):
        monkeypatch.delenv("OPENWAKEWORD_ENABLED", raising=False)
        senhor_tocado = []
        comandos = []
        daemon = VoiceDaemon(
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos.append(cmd),
            tocando_fn=lambda: False,
        )
        assert daemon._usar_oww is False
        assert daemon._oww_detector is None
        monkeypatch.setattr(daemon, "_transcrever_wake", lambda _a: "Frives, abra o Chrome")
        monkeypatch.setattr(daemon, "_transcrever_cmd", lambda _a: "Frives, abra o Chrome")

        for _ in range(10):
            daemon.processar_chunk(_bloco_fala(0.0014))
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.018))
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.0014))

        assert senhor_tocado == []
        assert comandos == ["abra o chrome"]
        assert daemon.estado == "DORMINDO"

    def test_desktop_padrao_desativa_palmas_e_usa_apenas_chamada_voz(self, monkeypatch):
        from core import voice_daemon

        monkeypatch.setenv("FRYIVS_MODE", "desktop")
        monkeypatch.setenv("CLAP_WAKE_ENABLED", "true")
        senhor_tocado = []
        comandos = []
        eventos_ws = []
        daemon = VoiceDaemon(
            tocar_senhor_fn=lambda: senhor_tocado.append(True),
            executar_comando_fn=lambda cmd: comandos.append(cmd),
            notificar_fn=lambda ev: eventos_ws.append(ev),
            tocando_fn=lambda: False,
        )
        assert daemon._usar_clap is False
        assert daemon._clap_detector is None

        # Calibra piso de ruído realista primeiro (~0.0014 -> limiar_rms=0.015)
        for _ in range(10):
            daemon.processar_chunk(_bloco_fala(0.0014))

        # Estalo/palma percussivo no modo Desktop não pode acordar a IA
        t = np.arange(200, dtype=np.float32) / 16000.0
        burst = (np.sin(2 * np.pi * 2400.0 * t) * np.exp(-t / 0.003)).astype(np.float32) * 0.45
        clap_chunk = np.zeros(CHUNK_SIZE, dtype=np.float32)
        clap_chunk[256 : 256 + len(burst)] = burst

        monkeypatch.setattr(daemon, "_transcrever_wake", lambda _a: "")
        daemon.processar_chunk(clap_chunk)
        daemon.processar_chunk(_bloco_silencio())
        daemon.processar_chunk(_bloco_silencio())
        daemon.processar_chunk(clap_chunk)
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert senhor_tocado == []
        assert daemon.estado == "DORMINDO"
        assert not any(ev.get("type") == "clap_detected" for ev in eventos_ws)

        monkeypatch.setattr(voice_daemon, "_daemon_instance", daemon)
        st = voice_daemon.status()
        assert st["clap"]["enabled"] is False
        assert st["clap"]["desktop_voice_only"] is True
        assert st["openwakeword"]["engine"] == "Whisper Wake Word (somente voz)"

        # Já a chamada de voz ("Frives...") acorda normalmente e executa o pedido
        monkeypatch.setattr(daemon, "_transcrever_wake", lambda _a: "Frives, que horas são?")
        monkeypatch.setattr(daemon, "_transcrever_cmd", lambda _a: "Frives, que horas são?")
        for _ in range(4):
            daemon.processar_chunk(_bloco_fala(0.08))
        for _ in range(4):
            daemon.processar_chunk(_bloco_silencio())

        assert comandos == ["que horas sao"]


class TestWebCoPilotNavigation:
    """Valida resolução de links ordinais e roteamento de navegação na aba aberta."""

    def test_resolver_indice_ordinal_links_e_resultados(self):
        from skills.web_automation import _resolver_indice_ordinal

        assert _resolver_indice_ordinal("abra o primeiro link") == 0
        assert _resolver_indice_ordinal("entre no segundo resultado") == 1
        assert _resolver_indice_ordinal("clique no terceiro vídeo") == 2
        assert _resolver_indice_ordinal("link 4") == 3
        assert _resolver_indice_ordinal("último link") == -1
        assert _resolver_indice_ordinal("botão de login") is None

    def test_skill_router_prioriza_interacao_na_aba_aberta(self):
        from core.skill_router import get_skill_router

        router = get_skill_router()
        schemas_link = router.search_relevant_skills("abra o primeiro link", top_k=4)
        nomes_link = [s["function"]["name"] for s in schemas_link]
        assert "clicar_elemento_web" in nomes_link
        assert "abrir_programa" not in nomes_link

        schemas_scroll = router.search_relevant_skills("role a página para baixo", top_k=4)
        nomes_scroll = [s["function"]["name"] for s in schemas_scroll]
        assert "interagir_pagina_web" in nomes_scroll

    def test_resposta_funcao_para_empresas(self):
        from core.llm import ask_fryvis, RESPOSTA_FUNCAO_EMPRESAS, _is_asking_about_companies

        perguntas = [
            "Qual a sua função para as empresas?",
            "Qual a função dela para as empresas?",
            "Como você pode ajudar empresas?",
            "Para que você serve em uma empresa?",
            "O que você faz para as empresas?",
        ]
        for p in perguntas:
            assert _is_asking_about_companies(p) is True
            resp, tools = ask_fryvis(p)
            assert resp == RESPOSTA_FUNCAO_EMPRESAS
            assert tools == []

        assert _is_asking_about_companies("Crie uma planilha de despesas da empresa") is False
        assert _is_asking_about_companies("Pesquise sobre a empresa Microsoft") is False

    def test_bloqueia_escuta_enquanto_esta_falando_ou_processando(self):
        from core import mute_state

        transcricoes = []
        daemon = VoiceDaemon(
            transcrever_wake_fn=lambda _a: transcricoes.append(1) or "Frives",
            tocar_senhor_fn=lambda: None,
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: True,
        )

        assert daemon.esta_falando() is True
        assert daemon.escuta_habilitada() is False

        for _ in range(8):
            daemon.processar_chunk(_bloco_fala(0.30))
        for _ in range(6):
            daemon.processar_chunk(_bloco_silencio())

        assert transcricoes == []
        assert daemon.estado == "DORMINDO"
        assert daemon.acionar_manual() is False

        daemon_proc = VoiceDaemon(
            transcrever_wake_fn=lambda _a: transcricoes.append(1) or "Frives",
            tocar_senhor_fn=lambda: None,
            executar_comando_fn=lambda _cmd: None,
            tocando_fn=lambda: False,
            processando_fn=lambda: True,
        )

        assert daemon_proc.esta_processando() is True
        assert daemon_proc.escuta_habilitada() is False

        for _ in range(8):
            daemon_proc.processar_chunk(_bloco_fala(0.30))
        for _ in range(6):
            daemon_proc.processar_chunk(_bloco_silencio())

        assert transcricoes == []
        assert daemon_proc.acionar_manual() is False

    def test_escuta_permitida_somente_em_repouso(self):
        from core import mute_state

        mute_state.set_muted(False)
        assert mute_state.is_processing() is False
        assert mute_state.is_speaking() is False
        assert mute_state.escuta_permitida() is True

        mute_state.iniciar_processamento()
        assert mute_state.is_processing() is True
        assert mute_state.escuta_permitida() is False
        mute_state.finalizar_processamento()
        assert mute_state.is_processing() is False
        assert mute_state.escuta_permitida() is True

        mute_state.definir_falando(True)
        assert mute_state.is_speaking() is True
        assert mute_state.escuta_permitida() is False
        mute_state.definir_falando(False, cooldown=0.0)
        assert mute_state.is_speaking() is False
        assert mute_state.escuta_permitida() is True


