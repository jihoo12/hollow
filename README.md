# hollow

Python 3 표준 라이브러리만 쓰는 경량 AI 에이전트입니다. 모델이 `bash` 도구로 셸 명령을 실행하고 결과를 이어서 처리합니다.

## 실행과 인증

```bash
export OPENAI_API_KEY="sk-..."        # .env에 적어도 됩니다
python3 hollow.py                     # 대화형 REPL
python3 hollow.py "현재 디렉터리의 파일을 보여 줘"
python3 hollow.py --base-url http://localhost:11434/v1 -m qwen2.5-coder
```

기본 인증 모드인 `--auth auto`는 API 키(`OPENAI_API_KEY` 또는 `--api-key`)나 API 주소(`OPENAI_BASE_URL` 또는 `--base-url`)가 지정되면 Chat Completions를 사용합니다. 둘 다 비어 있고 OAuth 자격 증명이 있으면 Codex Responses를 사용합니다. `--auth api-key` 또는 `--auth oauth`로 직접 지정할 수도 있습니다.

```bash
python3 hollow.py --login             # 브라우저에서 ChatGPT 로그인
python3 hollow.py --auth oauth "현재 프로젝트를 요약해 줘"
```

브라우저 콜백이 터미널에 도달하지 않으면 `Ctrl+C`를 눌러 콜백 URL이나 인증 코드를 붙여 넣습니다. 로그인 정보는 `~/.hollow/auth.json`에 권한 `0600`으로 저장됩니다. 이 파일이 없으면 `~/.codex/auth.json`의 Codex CLI 토큰을 읽습니다. 만료된 토큰은 자동으로 갱신해 저장합니다.

모델은 `-m` 또는 `HOLLOW_MODEL`로 지정합니다. OAuth 기본 모델은 `~/.codex/config.toml`의 `model`(없으면 `gpt-5.3-codex`)을 사용하며 `OPENAI_OAUTH_MODEL`로 바꿀 수 있습니다. Chat Completions 기본 모델은 `gpt-4o-mini`이며 `OPENAI_MODEL`로 바꿀 수 있습니다. 같은 인증 모드에서 세션을 이어갈 때 모델을 따로 지정하지 않으면 저장된 모델을 사용합니다.

## 프롬프트와 세션

시스템 프롬프트는 `hollow.py` 옆의 [PROMPT.md](PROMPT.md)에서 읽습니다. `--prompt-file` 또는 `HOLLOW_PROMPT_FILE`로 파일을 바꾸고, `--system` 또는 `HOLLOW_SYSTEM_PROMPT`로 내용을 직접 지정할 수 있습니다. `--system ""`로 시스템 메시지를 생략하면 OAuth 요청에는 백엔드가 요구하는 최소 지시문이 들어갑니다. 세션을 이어갈 때도 현재 프롬프트 설정을 적용합니다.

완료한 턴마다 세션을 `.hollow/sessions/`에 JSON으로 저장합니다. `--sessions-dir` 또는 `HOLLOW_SESSIONS_DIR`로 경로를 바꿀 수 있습니다. 시작과 종료 시 세션 ID가 표준 오류에 표시됩니다.

```bash
python3 hollow.py --sessions                         # ID, 갱신 시각, 메시지 수, 첫 질문
python3 hollow.py --resume                           # 최근 세션 (--continue 또는 -c)
python3 hollow.py --resume 20261206-123000-a1b2       # ID 또는 고유한 접두사
python3 hollow.py -c "이어서 설명해 줘"
```

REPL에서 `/sessions`로 목록을 보고, `/resume [id]`로 대화를 이어갈 수 있습니다. `/new`는 새 ID로 시작하고, `/clear`는 현재 ID의 대화 기록을 비웁니다. `/quit`로 종료합니다.

`--confirm`은 각 `bash` 명령 실행 전에 확인합니다. `--timeout`의 기본값은 명령당 30초이며 `--max-steps`의 기본값은 턴당 20단계입니다. 오류가 나거나 단계 한도에 도달한 턴은 저장되지 않습니다.

```bash
python3 -m unittest -v test_hollow.py
```
