# hollow

[English](README.md) | **한국어**

Node.js만으로 돌아가는 경량 AI 에이전트 하네스입니다. 의존성도 빌드 단계도 없습니다. 모델이 `bash` 도구로 셸 명령을 실행하고 결과를 이어서 처리합니다. 프롬프트, 도구, 그리고 대화하는 웹 UI까지 자기 하네스를 스스로 고칠 수 있습니다.

## 구조

```
src/
  main.ts      # 진입점 (node src/main.ts)
  cli.ts       # 명령줄 인자
  repl.ts      # 대화형 REPL과 슬래시 명령
  web.ts       # 로컬 브라우저 UI (--web): 프로필의 ui/ 또는 내장 화면을 띄움
  web/         # 내장 화면(index.html)과 그 화면이 쓰는 API 설명(API.md)
  ui.ts        # 턴 출력이 가는 곳: 터미널 또는 웹 UI
  sessions.ts  # 세션의 모델/추론 강도/프로필 결정, 턴 실행
  agent.ts     # 에이전트 루프 (모델 호출 → 도구 실행 반복)
  context.ts   # AI가 자기 컨텍스트를 고치는 context 도구
  tools.ts     # bash 도구, 프로필 도구 로딩/실행
  profiles.ts  # 프로필과 시스템 프롬프트
  llm.ts       # Chat Completions 클라이언트, 스트리밍, 재시도
  oauth.ts     # Sign in with ChatGPT, Responses API
  storage.ts   # 세션/인증 JSON 저장
  abort.ts     # 턴 중단 (Ctrl+C, Stop)
profiles/      # 하네스 프로필 (AI가 직접 고치는 영역)
test/
```

Node.js 24 이상이 필요합니다. TypeScript 소스를 빌드 없이 바로 실행합니다. 저장소 루트에서 `node src/main.ts`로 실행하거나, `npm link`를 한 번 해 두면 `hollow` 명령으로 쓸 수 있습니다. 아래 예시는 `hollow`로 적었습니다.

## 실행과 인증

```bash
export OPENAI_API_KEY="sk-..."        # .env에 적어도 됩니다
hollow                                # 대화형 REPL
hollow --web                          # 같은 것을 브라우저 창에서
hollow "현재 디렉터리의 파일을 보여 줘"
hollow --base-url http://localhost:11434/v1 -m qwen2.5-coder
```

### 공식 Sign in with ChatGPT (OAuth)

API 키 대신 OpenAI 공식 **Sign in with ChatGPT** OAuth 2.0(PKCE + 동적 앱 등록 `dynamic_agent_client`)으로 연결할 수 있습니다.

```bash
hollow --login             # 브라우저에서 ChatGPT 앱 연결 동의
hollow --models            # 플랜에서 사용 가능한 모델 목록 조회
hollow "현재 프로젝트를 요약해 줘"
hollow --logout            # 토큰 폐기 및 로컬 인증 삭제
```

- `--login`을 실행하면 ChatGPT 웹사이트에서 `hollow` 앱 연결 및 플랜 사용 권한(`chatgpt.tokens.use.direct`) 동의 화면이 열립니다. 브라우저가 hollow로 돌아오지 못하면 Ctrl+C를 누르고 콜백 URL을 붙여넣으면 됩니다.
- 발급된 앱 ID(`oaiapp_...`)와 토큰은 `~/.hollow/auth.json`(권한 `0600`)에만 저장되며, 다른 도구의 자격 증명을 읽지 않습니다.
- 미리 등록한 앱 ID가 있다면 `--client-id` 또는 `OPENAI_OAUTH_CLIENT_ID`로 지정할 수 있습니다.
- 연결 해제나 주간 사용량 한도 관리는 ChatGPT의 `Settings > Security and login > Sign in with ChatGPT` 또는 `--logout`으로 할 수 있습니다.
- 인증 후 요청은 공식 `https://api.openai.com/v1/responses` 엔드포인트로 전송되며 만료된 토큰은 자동 갱신됩니다.

기본 인증 모드인 `--auth auto`는 API 키(`OPENAI_API_KEY` 또는 `--api-key`)나 API 주소(`OPENAI_BASE_URL` 또는 `--base-url`)가 지정되면 Chat Completions를, 둘 다 비어 있고 `~/.hollow/auth.json`이 있으면 OAuth를 사용합니다. `--auth api-key` 또는 `--auth oauth`로 직접 지정할 수 있습니다.

모델은 `-m` 또는 `HOLLOW_MODEL`로 지정합니다. OAuth 기본 모델은 `gpt-5.6-sol`(`OPENAI_OAUTH_MODEL`로 변경 가능), Chat Completions 기본 모델은 `gpt-4o-mini`(`OPENAI_MODEL`로 변경 가능)입니다. 추론 강도는 `--effort` 또는 `HOLLOW_EFFORT`(`none`, `low`, `medium`, `high`, `xhigh`, `max`, `default`)로 지정할 수 있습니다. 같은 인증 모드에서 세션을 이어갈 때 따로 지정하지 않으면 저장된 모델과 추론 강도를 유지합니다.

## 프로필과 자기 개선

hollow는 AI가 스스로 하네스를 고칠 수 있도록 설계되어 있습니다. 이런 변경은 프로필 단위로 이뤄지므로, 특정 작업에 맞춘 변경이 범용 설정을 덮어쓰지 않습니다.

```
profiles/
  default/
    PROMPT.md        # 시스템 프롬프트
    config.json      # 선택: {"model": "...", "effort": "...", "context_warn": 100000}
    tools/*.ts       # 선택: AI가 직접 만드는 도구
    ui/              # 선택: AI가 직접 만드는 웹 UI (--web이 내장 화면 대신 띄움)
```

- 시스템 프롬프트는 프로필의 `PROMPT.md`에 짧은 하네스 안내(프로필 경로, 고치는 방법)를 덧붙인 것입니다.
- 도구 파일은 `SPEC = {name, description, parameters}`와 `run(args, ctx)`를 export합니다. `run`은 문자열이나 문자열을 돌려주는 Promise를 반환합니다. `ctx`는 `{signal, cwd, timeout, log}`입니다. Stop이나 Ctrl+C를 누르면 `signal`이 중단되고, 도구가 이를 무시해도 하네스는 기다리지 않고 턴을 멈춥니다. `log(text)`는 사용자에게 진행 상황을 보여 줍니다(모델에게는 가지 않음). 파일은 타입만 지우고 실행하는 TypeScript라서, 컴파일이 필요한 문법(enum, namespace)은 오류로 표시됩니다. `.js`, `.mjs`도 됩니다. 파일이 바뀔 때마다 다시 불러오므로 AI가 만든 도구를 같은 턴 안에서 바로 쓸 수 있습니다. `_`로 시작하는 파일은 무시합니다.
- 도구나 `config.json`에 오류가 있으면 시스템 프롬프트에 오류가 표시되어 AI가 직접 고칠 수 있습니다. 하네스는 멈추지 않습니다.
- 모델/추론 강도 우선순위: `-m`/`--effort` > 프로필 `config.json` > 환경 변수 > 저장된 세션 > 기본값.
- 프로필은 git으로 관리되므로 AI가 바꾼 내용을 `git diff`로 검토하고 되돌릴 수 있습니다.

```bash
hollow --profile research "..."   # 또는 HOLLOW_PROFILE=research
```

REPL에서 `/profile`로 목록, `/profile <name>`으로 전환, `/profile new <name> [source]`로 현재(또는 지정한) 프로필을 복사해 새 프로필을 만들고 전환합니다. 세션은 사용한 프로필을 기억합니다. 프로필 위치는 `--profiles-dir` 또는 `HOLLOW_PROFILES_DIR`로 바꿀 수 있고, `default`가 없으면 자동으로 만듭니다.

`--prompt-file`(`HOLLOW_PROMPT_FILE`)은 프로필의 `PROMPT.md` 대신 다른 파일을 쓰고, `--system`(`HOLLOW_SYSTEM_PROMPT`)은 하네스 안내를 포함한 시스템 프롬프트 전체를 대체합니다. `--system ""`로 시스템 메시지를 생략할 수 있습니다.

### AI가 만드는 UI

웹 UI를 바꿔 달라고 하면("다크/라이트 전환 버튼 달아 줘", "턴마다 토큰 사용량 보여 줘", "화면을 둘로 나눠 줘") AI가 자기 프로필의 `ui/` 폴더를 고칩니다.

- `profiles/<name>/ui/index.html`이 있으면 `--web`은 내장 화면 대신 그 폴더를 띄웁니다. AI는 `src/web/`을 복사해서 시작하고, [`src/web/API.md`](src/web/API.md)에 적힌 규약(엔드포인트, 이벤트, 토큰)을 따릅니다.
- `ui/` 안의 파일이 바뀌면 열려 있는 페이지가 알아서 새로고침되어, AI가 고치는 모습이 바로 보입니다.
- **`/_safe/`는 항상 내장 화면을 띄웁니다.** AI가 UI를 망가뜨리면 시작할 때 출력된 `http://127.0.0.1:<port>/_safe/`를 열고 무엇이 문제인지 말해 주세요. AI가 `ui/`를 고치는 동안 그 화면에서 지켜볼 수 있습니다.
- UI는 프로필마다 따로라서 `/profile`로 전환하면 화면도 바뀝니다. 내장 화면으로 돌아가려면 `ui/`를 지우면 됩니다.
- 페이지는 다른 출처에서 아무것도 불러올 수 없습니다(Content-Security-Policy가 CDN을 막습니다). 라이브러리는 `ui/` 안에 파일로 넣어야 합니다.

## 컨텍스트 관리 (AI가 직접)

하네스는 대화를 자동으로 자르거나 요약하지 않습니다. 대신 모델에게 내장 `context` 도구를 주고 컨텍스트 관리를 맡깁니다.

- `list`: 메시지별 번호, 역할, 크기, 미리보기와 전체 토큰 추정치
- `show`: 메시지 하나를 전체 표시
- `set`: 메시지 하나의 내용을 다시 쓰기 (예: 큰 도구 출력을 필요한 요점만 남기기)
- `replace`: 연속된 메시지 범위를 요약 노트 하나로 바꾸거나, 내용 없이 지우기

시스템 메시지와 현재 단계의 메시지는 고칠 수 없고, 도구 호출과 그 출력은 함께 남기거나 함께 지워야 합니다. 그래서 어떻게 편집해도 API에 보낼 수 있는 기록이 유지됩니다. 컨텍스트가 `--context-warn`(`HOLLOW_CONTEXT_WARN`, 프로필 `config.json`의 `"context_warn"`, 기본 100000토큰, `0`이면 끔)을 넘으면 도구 출력 끝에 정리를 권하는 한 줄이 붙습니다. 시스템 프롬프트는 바꾸지 않으므로 프롬프트 캐시가 깨지지 않습니다. REPL의 `/context`로 사람도 같은 목록을 볼 수 있습니다.

## 세션

완료한 턴마다 세션을 `.hollow/sessions/`에 JSON으로 저장합니다. `--sessions-dir` 또는 `HOLLOW_SESSIONS_DIR`로 경로를 바꿀 수 있습니다. 시작과 종료 시 세션 ID가 표준 오류에 표시됩니다. 이전 Python 버전이 저장한 세션도 그대로 불러옵니다.

```bash
hollow --sessions                         # ID, 갱신 시각, 메시지 수, 첫 질문
hollow --resume                           # 최근 세션 (--continue 또는 -c)
hollow --resume 20261206-123000-a1b2       # ID 또는 고유한 접두사
hollow -c "이어서 설명해 줘"
```

REPL에서 `/model [name]`으로 모델 조회/변경, `/effort [level]`로 추론 강도 조회/변경, `/profile`로 프로필 관리, `/sessions`로 세션 목록 보기, `/resume [id]`로 대화 이어가기를 할 수 있습니다. `/new`는 새 ID로 시작하고, `/clear`는 현재 ID의 대화 기록을 비웁니다. `/quit`로 종료합니다.

REPL에서 여러 줄을 입력하는 방법은 세 가지입니다.

- `"""`로 시작해 `"""`로 끝나는 줄까지 한 메시지로 보냅니다(들여쓰기 유지). 입력 중 Ctrl+C로 취소할 수 있습니다.
- 줄 끝에 `\`를 붙이면 다음 줄로 이어집니다.
- 여러 줄을 붙여넣으면 자동으로 한 메시지로 묶습니다(터미널에서만).

## 웹 UI

`hollow --web`은 같은 에이전트를 터미널 대신 브라우저 화면으로 띄웁니다. 답변은 스트리밍되며 마크다운으로 렌더링되고, `bash` 명령은 출력과 종료 상태가 담긴 접이식 블록으로 보입니다. 세션 목록과 프로필/모델/추론 강도 설정, 라이트/다크 전환 버튼(직접 고르기 전까지는 시스템 테마를 따름)도 있습니다. **Stop**은 Ctrl+C처럼 턴을 멈추고(실행 중인 명령은 종료, 진행 상황은 저장), "Ask before running commands"를 켜면 명령마다 **Run**/**Deny**를 누를 때까지 기다립니다. 입력창에서도 REPL의 슬래시 명령(`/new`, `/clear`, `/model`, `/effort`, `/profile`, `/resume`)을 쓸 수 있습니다. Enter로 보내고 Shift+Enter로 줄을 바꿉니다. 이 화면 전체를 AI가 자기 화면으로 바꿀 수 있습니다: [AI가 만드는 UI](#ai가-만드는-ui)를 보세요.

```bash
hollow --web                    # http://127.0.0.1:8765/#token=... 을 엽니다
hollow --web -c                 # 최근 세션 이어서
hollow --web --no-browser --port 9000
```

서버는 127.0.0.1에서만 열립니다(기본 포트 8765, `--port` 또는 `HOLLOW_WEB_PORT`, 사용 중이면 빈 포트를 고릅니다). 셸 명령을 실행할 수 있는 서버라서 모든 API 호출에 출력된 URL의 무작위 토큰이 필요하고, 다른 Host 헤더로 온 요청은 거절합니다. 그래서 브라우저에 열린 다른 웹 페이지가 hollow를 조작할 수 없습니다. 토큰은 실행할 때마다 바뀌니 터미널에 나온 URL로 여세요. 터미널에서 Ctrl+C를 누르면 서버가 꺼집니다(실행 중인 턴은 먼저 멈추고 저장합니다).

## 도구 실행과 안정성

`--confirm`은 각 `bash` 명령 실행 전에 확인합니다. `--timeout`의 기본값은 명령당 30초이며, 시간이 초과되면 명령이 띄운 백그라운드 프로세스까지 함께 종료합니다. 명령의 표준 입력은 비어 있고, 표준 오류는 순서대로 표준 출력에 합쳐지며, 긴 출력은 앞부분과 뒷부분을 남기고 가운데를 자릅니다. `--max-steps`의 기본값은 턴당 20단계입니다.

모델 응답은 스트리밍으로 바로 출력되고, 429·5xx·네트워크 오류는 백오프하며 최대 4번 시도합니다(출력이 시작된 뒤에는 재시도하지 않습니다). 서버가 2분 동안 아무것도 보내지 않으면 네트워크 오류로 봅니다. 턴 도중 Ctrl+C를 누르거나 오류·단계 한도로 멈추면 그때까지의 진행 내용을 저장하고(실행되지 않은 도구 호출은 중단됨으로 표시) REPL로 돌아옵니다. "계속"이라고 입력하면 이어서 진행합니다. 모델이 한 번도 응답하지 못한 턴은 저장하지 않습니다.

## 개발

```bash
npm test          # node --test, 설치 필요 없음
npm install       # 타입 검사기용으로만 필요
npm run check     # tsc --noEmit
```
