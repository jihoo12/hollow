# hollow

[English](README.md) | **한국어**

Node.js만으로 돌아가는 경량 AI 에이전트 하네스입니다. 의존성도 빌드 단계도 없습니다. 모델이 `bash` 도구로 셸 명령을 실행하고 결과를 이어서 처리합니다. 프롬프트, 도구, 그리고 대화하는 웹 UI까지 자기 하네스를 스스로 고칠 수 있습니다.

## 설치

Node.js 24 이상이 필요합니다.

```bash
npm install -g @jihoo12/hollow   # `hollow` 명령이 생깁니다
npx @jihoo12/hollow              # 설치 없이 바로 써 보기
```

npm으로 설치하면 프로필은 `~/.hollow/profiles`에 있습니다(처음 실행할 때 `default` 프로필이 복사됩니다). 그래서 AI가 고친 하네스가 업데이트 후에도 남아 있습니다. 다른 곳에 두려면 `HOLLOW_PROFILES_DIR`를 설정하거나 `--profiles-dir`를 쓰세요.

저장소를 클론해서 쓸 때는 TypeScript 소스를 빌드 없이 바로 실행합니다. 저장소 루트에서 `node src/main.ts`로 실행하거나, `npm link`를 한 번 해 두면 `hollow` 명령으로 쓸 수 있고, 프로필은 저장소의 `profiles/`에 그대로 있습니다. (Node는 `node_modules` 안의 파일에서 타입을 제거해 주지 않기 때문에, npm 패키지에는 배포할 때 컴파일한 JavaScript가 들어갑니다.) 아래 예시는 `hollow`로 적었습니다.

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
  context.ts   # AI와 사용자가 함께 다루는 context / Working Memory(RAM) 도구
  ram.ts       # Live File Slots, Pinned Notes, 0토큰 뮤트/중복제거, 프롬프트 캐시 경계 추적
  checkpoints.ts # 턴마다 프로필 스냅숏, /diff와 /undo
  feedback.ts  # 암묵적 피드백: 사용자의 다음 행동으로 턴에 라벨 (--feedback, --harvest)
  evals.ts     # --eval: 과제 파일로 프로필 평가
  delegates.ts # hollow의 task 도구가 호출하는 외부 CLI 위임 에이전트(claude·agy)
  tools.ts     # bash 도구, 프로필 도구 로딩/실행
  profiles.ts  # 프로필과 시스템 프롬프트
  llm.ts       # Chat Completions 클라이언트, 스트리밍, 재시도
  oauth.ts     # Sign in with ChatGPT, Responses API
  storage.ts   # 세션/인증 JSON 저장
  abort.ts     # 턴 중단 (Ctrl+C, Stop)
profiles/      # 하네스 프로필 (AI가 직접 고치는 영역)
evals/         # --eval용 예시 과제
test/
```

## 실행과 인증

```bash
export OPENAI_API_KEY="sk-..."        # .env에 적어도 됩니다
hollow                                # 대화형 REPL
hollow --web                          # 같은 것을 브라우저 창에서
hollow "현재 디렉터리의 파일을 보여 줘"
git diff | hollow "이 변경을 검토해 줘"   # 파이프로 넣은 입력은 프롬프트에 붙습니다
hollow --json "TODO가 몇 개야?" | jq -r 'select(.type == "done").answer'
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
    prompts/*.md     # 하네스가 모델에게 하는 나머지 말 전부 (아래 참고)
    config.json      # 선택: {"model": "...", "effort": "...", "context_warn": 100000, "subagent": {"model": "...", "effort": "..."}}
    tools/*.ts       # 도구: default에는 read, write, edit, search가 들어 있고 AI가 더 만듭니다
    ui/              # 선택: AI가 직접 만드는 웹 UI (--web이 내장 화면 대신 띄움)
```

- **하네스가 모델에게 하는 말은 전부 프로필에 있습니다.** 시스템 프롬프트는 프로필의 `PROMPT.md` 그대로이고, 하네스는 `{{자리표시자}}`(`profile`, `profile_dir`, `profiles_dir`, `core_dir`, `web_dir`, `node_version`, `evals_readme`, `delegates`, `cwd`, `workspace`, `web_hint`, `profile_errors`)만 채웁니다. `workspace` 스냅숏은 턴 시작 시 고정되어 프롬프트 캐시를 깨지 않고, `web_hint`는 `--web` 모드에서만 주입됩니다. 나머지 문구는 `prompts/`에 있습니다: `subagent.md`(`task` 서브에이전트의 시스템 프롬프트에 덧붙음), `delegate.md`(`claude`·`agy`에 `task`를 위임할 때 덧붙음, `{{name}}`, `{{mode}}`), `recovery.md`(컨텍스트가 넘쳤을 때, `{{index}}`), `context-warn.md`(정리하라는 알림, `{{tokens}}`), `max-steps.md`(스텝 한도 도달 시 마무리 요약, `{{max_steps}}`). 파일이 없으면 아무 말도 하지 않습니다. 도구 설명(`bash`, `context`, `task`)은 각 도구 정의의 일부라서 코드에 남아 있습니다.
- 도구 파일은 `SPEC = {name, description, parameters}`와 `run(args, ctx)`를 export합니다. `run`은 문자열이나 문자열을 돌려주는 Promise를 반환합니다. `ctx`는 `{signal, cwd, timeout, log}`입니다. Stop이나 Ctrl+C를 누르면 `signal`이 중단되고, 도구가 이를 무시해도 하네스는 기다리지 않고 턴을 멈춥니다. `log(text)`는 사용자에게 진행 상황을 보여 줍니다(모델에게는 가지 않음). 파일은 타입만 지우고 실행하는 TypeScript라서, 컴파일이 필요한 문법(enum, namespace)은 오류로 표시됩니다. `.js`, `.mjs`도 됩니다. 파일이 바뀔 때마다 다시 불러오므로 AI가 만든 도구를 같은 턴 안에서 바로 쓸 수 있습니다. `_`로 시작하는 파일은 무시합니다.
- 기본 `default` 프로필에는 `read`(줄 번호, offset/limit, 기본 400줄), `write`, `edit`(단일·다중 `edits[]` 원자적 치환, 실패 시 가장 유사한 줄 스니펫 힌트), `search`(`grep`·`files`·`outline` 심볼 맵, 토큰 예산 제한) 도구가 들어 있습니다. 평범한 프로필 도구라서 AI가 고칠 수 있고, 빈 상태로 만든 프로필에는 없습니다. `default` 프로필이 없으면 기본 프로필을 복사해서 만듭니다. 한 스텝 안의 연속된 읽기 전용 독립 도구(`read`, `search`, `readonly: true`인 `task`)는 병렬 실행됩니다(`--confirm`이 꺼져 있을 때).
- 도구나 `config.json`에 오류가 있으면 시스템 프롬프트에 오류가 표시되어 AI가 직접 고칠 수 있습니다. 하네스는 멈추지 않습니다.
- 모델/추론 강도 우선순위: `-m`/`--effort` > 프로필 `config.json` > 환경 변수 > 저장된 세션 > 기본값.
- **체크포인트:** 턴마다 시작 전에 프로필 파일을 저장합니다(`<profiles>/.snapshots/`, 바뀐 것이 있을 때만). 턴에서 프로필이 바뀌면 무엇이 바뀌었는지 알려 주고, `/diff`로 unified diff를 보고, `/undo`로 지금과 다른 가장 최근 저장 상태로 되돌립니다(반복하면 더 이전으로). 프로필은 git으로도 관리되므로 `git diff`도 쓸 수 있습니다.

```bash
hollow --profile research "..."   # 또는 HOLLOW_PROFILE=research
```

REPL에서 `/profile`로 목록, `/profile <name>`으로 전환, `/profile new <name> [source]`로 현재(또는 지정한) 프로필을 복사해 새 프로필을 만들고 전환합니다. 세션은 사용한 프로필을 기억합니다. 프로필 위치는 `--profiles-dir` 또는 `HOLLOW_PROFILES_DIR`로 바꿀 수 있고, `default`가 없으면 자동으로 만듭니다.

`--prompt-file`(`HOLLOW_PROMPT_FILE`)은 프로필의 `PROMPT.md` 대신 다른 파일을 쓰고, `--system`(`HOLLOW_SYSTEM_PROMPT`)은 시스템 프롬프트 전체를 대체합니다. `--system ""`로 시스템 메시지를 생략할 수 있습니다.

### 프로필 평가 (`--eval`)

프로필을 바꿔서 나아졌는지는 재 봐야 압니다. `--eval DIR`은 `DIR`의 과제 파일을 모두 실행하고 프로필마다 결과를 보여 줍니다.

```bash
hollow --eval evals                                  # 현재 프로필
hollow --eval evals --profile default,research --repeat 3 --concurrency 4
```

과제 파일은 마크다운 파일로, 앞부분에 `setup`(선택)과 `check` 명령을 적고 그 뒤에 프롬프트를 씁니다([`evals/README.md`](evals/README.md) 참고). 실행마다 새 임시 폴더에서 시작합니다. `setup`이 폴더를 준비하고, 에이전트가 그 안에서 일하고, `check`가 판정합니다(종료 코드 0이면 통과). `--concurrency`(`-j`, `HOLLOW_EVAL_CONCURRENCY`)로 여러 실행을 병렬로 돌릴 수 있습니다. 요약에는 프로필별 통과 수, 평균 단계·도구 호출·입력 토큰·캐시 적중률(`cache%`)·출력 토큰·시간과 과제×프로필 표가 나오고, 전체 결과(세부 토큰 및 단계별 도구 트레이스 포함)는 `.hollow/evals/`에 저장됩니다. 모든 실행이 통과해야 종료 코드가 0입니다. 시스템 프롬프트가 AI에게 `--eval`을 알려 주므로 AI가 자기 변경을 직접 확인할 수 있습니다.

### 평가를 통한 프로필 개선 (`--evolve`)

```bash
node src/main.ts --evolve evals/evo-bench --evolve-mode prompt-only --generations 3 --branches 2 --repeat 3
```

`--evolve`는 기준 프로필을 평가한 뒤 후보를 만들고, 학습 과제의 통과율·토큰 비용·프롬프트 크기로 후보를 비교합니다. 같은 부모에서 다시 후보를 만들 때는 최근 4회의 가설, 탈락 이유, 학습 점수를 다음 제안에 넘깁니다. 홀드아웃 과제와 결과는 제안에 넘기지 않고 별도로 기록합니다([과제 분할 규칙](evals/README.md#train-and-holdout-for-evolve)).

결과는 `.hollow/evolve/`에 저장되며 실행 중 활성 프로필은 바뀌지 않습니다. 웹 UI의 Evolution Lab에서 후보의 변경 사항과 평가를 검토하고, 적용할 후보를 직접 선택할 수 있습니다. 프롬프트만 바꾸는 예제부터 시작하세요. 다른 모드에서는 생성된 도구나 훅 코드가 로컬에서 실행될 수 있습니다.

### 사용자 반응에서 배우기 (`--feedback`, `--harvest`)

`--evolve`의 병목은 eval이고, eval을 손으로 쓰는 일은 느립니다. 그래서 hollow는 사용하는 동안 eval 재료를 모읍니다. 매 턴(REPL, `--web`, 단발 프롬프트)이 끝나면 사용자가 다음에 무엇을 하는지 보고 그 턴에 라벨을 붙입니다. 사용자가 따로 할 일은 없습니다.

| 턴 이후 사용자의 행동 | 신호 | 가중치 |
|---|---|---|
| 턴이 방금 쓴 파일을 고치거나 지움 | `edited_after` (사용자의 diff 보관) | −3 |
| 메시지를 수정해서 다시 실행함 (웹 UI) | `rerun` | −3 |
| 같은 요청을 말만 바꿔 다시 함 | `rephrased` | −2 |
| 다음 메시지를 정정으로 시작함 ("아니", "다시", "no", "wrong"…) | `negative_reply` | −2 |
| Stop / Ctrl+C를 누름 | `interrupted` | −2 |
| 턴이 바꾼 프로필을 `/undo`로 되돌림 | `profile_undo` | −2 |
| 턴이 만든 파일을 그대로 커밋함 | `committed` | +3 |
| 고맙다고 하거나 승인함 | `positive_reply` | +2 |
| 문제 신호 없이 다음 주제로 넘어감 | `moved_on` | +1 |

라벨은 가장 강한 신호를 따릅니다. `retried`, `corrected`, `interrupted`가 먼저이고, 나머지는 점수로 `rejected`, `neutral`, `accepted` 중 하나가 됩니다. 추적하는 파일은 write/edit 계열 도구가 지정한 경로와, git 저장소라면 턴 동안 상태가 바뀐 파일입니다. 그래서 `bash`로 쓴 파일도 잡힙니다. 각 기록에는 프롬프트, 답변의 끝부분, 도구 호출 기록, 턴이 각 파일에 남긴 내용이 들어 있습니다. 그래서 재실행으로 턴의 메시지가 사라져도 기록만으로 내용을 알 수 있습니다. 기록은 세션 파일(`feedback`)에만 저장되며 로컬에 남습니다.

```bash
hollow --feedback        # 저장된 세션 전체의 라벨과 eval로 만들 만한 턴
hollow --harvest 5       # 반응이 나빴던 턴을 최대 5개까지 evals/distilled/ 의 eval로 증류
hollow --evolve evals/distilled --holdout evals/evo-bench
```

현재 세션의 턴은 REPL의 `/feedback`이나 웹 API의 `feedback` 명령으로 볼 수 있습니다. `--harvest`가 eval로 만드는 대상은 corrected와 retried 턴, 그리고 점수가 −2 이하인 interrupted와 rejected 턴입니다. 각 턴은 증거와 함께 distiller로 넘어가며, 사용자가 직접 고친 diff는 기대 결과의 정답으로 쓰입니다. 기존 유효성 검사를 그대로 거쳐서, `setup`이 실행되고 손대지 않은 상태에서 `check`가 실패하는 eval만 남깁니다. 한 턴은 eval이 남든 거부되든 한 번만 수확합니다.

### AI가 만드는 UI

웹 UI를 바꿔 달라고 하면("다크/라이트 전환 버튼 달아 줘", "턴마다 토큰 사용량 보여 줘", "화면을 둘로 나눠 줘") AI가 자기 프로필의 `ui/` 폴더를 고칩니다.

- `profiles/<name>/ui/index.html`이 있으면 `--web`은 내장 화면 대신 그 폴더를 띄웁니다. AI는 `src/web/`을 복사해서 시작하고, [`src/web/API.md`](src/web/API.md)에 적힌 규약(엔드포인트, 이벤트, 토큰)을 따릅니다.
- `ui/` 안의 파일이 바뀌면 열려 있는 페이지가 알아서 새로고침되어, AI가 고치는 모습이 바로 보입니다.
- **`/_safe/`는 항상 내장 화면을 띄웁니다.** AI가 UI를 망가뜨리면 시작할 때 출력된 `http://127.0.0.1:<port>/_safe/`를 열고 무엇이 문제인지 말해 주세요. AI가 `ui/`를 고치는 동안 그 화면에서 지켜볼 수 있습니다.
- UI는 프로필마다 따로라서 `/profile`로 전환하면 화면도 바뀝니다. 내장 화면으로 돌아가려면 `ui/`를 지우면 됩니다.
- 페이지는 다른 출처에서 아무것도 불러올 수 없습니다(Content-Security-Policy가 CDN을 막습니다). 라이브러리는 `ui/` 안에 파일로 넣어야 합니다. 내장 화면에는 [marked](https://github.com/markedjs/marked)(MIT), [D3.js](https://d3js.org/)(ISC, `src/web/d3.min.js`), [KaTeX](https://katex.org/)(MIT, `src/web/katex.min.js`, `katex.min.css`, `fonts/*.woff2`)가 함께 들어 있습니다. 마크다운 본문 속 원시 HTML은 글자로 이스케이프해 명령 실행 토큰을 보호하고, 대신 AI가 답변에 넣은 `widget`·`d3`·`html`·`svg` 코드 블록은 토큰에 접근할 수 없는 불투명 출처(`sandbox="allow-scripts"`, `allow-same-origin` 없음, `default-src 'none'`) iframe 안에서 D3.js와 테마 변수와 함께 실시간 인터랙티브 UI로 렌더링됩니다. 수식(`$...$`, `$$...$$`, `\(...\)`, `\[...\]`)도 KaTeX로 렌더링됩니다.

## 외부 에이전트 위임: claude와 agy

대화의 주체는 항상 hollow 하나입니다. `claude`(Claude Code)나 `agy` CLI가 설치돼 있으면, hollow가 필요할 때 스스로 판단해 `task` 도구(`agent: "claude" | "agy"`, 읽기 전용 리뷰·조사용 `readonly: true`)로 독립된 하위 작업을 위임할 수 있습니다.

- 각자의 명령줄 도구(`claude -p`, `agy -p`, stream-json 출력)로 실행하므로, 그 서비스에 로그인한 내 계정을 그대로 씁니다. 진행 상황과 도구 호출이 실시간으로 `task` 서브에이전트 패널 안에 표시되고, Stop으로 프로세스 그룹 전체를 멈출 수 있습니다.
- 최종 보고만 `task` 도구 결과로 돌아오므로, hollow가 제어권을 넘기지 않고 직접 결과를 확인·검증·통합해 마무리합니다.
- agy는 작업 폴더만 보이는 샌드박스에서 명령을 실행합니다. 그래서 hollow를 실행 중인 Node.js가 홈 폴더 아래(nvm, fnm, volta 등)에 있으면 그 폴더를 `--add-dir`로 넘깁니다. 다른 폴더가 필요하면 `"args": ["--add-dir", "..."]`를 넣으세요.
- 설정은 프로필의 `config.json`에 적습니다: `"agents": {"claude": {"command": "claude", "model": "...", "args": [...]}, "agy": {...}}`. `readonly: true`로 위임할 때는 `claude`에 `--permission-mode plan`, `agy`에 `--mode plan --sandbox`를 전달합니다.
- `/agents`는 위임 가능한 에이전트 설치 상태와 설정을 보여 줍니다.

## 컨텍스트와 Working Memory (RAM) — WYSIWYG 직접 조작

하네스는 대화를 몰래 자르거나 자동 요약하지 않습니다. 대신 **모델의 작업기억(RAM) 자체를 사람과 AI가 투명하게 공유하고 직접 편집**합니다.

- **Live File Slots (살아있는 파일 슬롯):** 파일을 RAM에 마운트해 두면 매 요청 직전 디스크에서 최신 내용을 그대로 읽어 주입합니다. 같은 파일을 여러 번 `read`해 낡은 사본이 쌓이는 대신, 탭 닫듯 언마운트하면 0토큰으로 즉시 빠집니다. 웹 UI의 RAM 독(`Ctrl/⌘J`)이나 REPL `/mount <path> [start-end]`로 마운트할 수 있고, 모델도 `context(action="mount", path="...")`로 직접 마운트합니다.
- **Pinned Notes:** 목표·제약·설계 결정을 캐시 프리픽스에 고정해 두는 인라인 편집 카드입니다(`/pin`, `context(action="pin", ...)`).
- **0토큰 직접 조작 & 프롬프트 캐시 경계(Cache Frontier):**
  - 웹 UI 상단의 **RAM Flamebar**가 모델 머릿속의 모든 블록 무게와 **실제 캐시 히트 경계(`⚡ Prompt Cache Frontier`)**를 해시 프리픽스 단위로 실시간 표시합니다.
  - 각 블록에서 **Mute / Restore**(0토큰·가역적 제외, 도구 호출/결과 쌍 자동 유지), **Edit RAM**(대화 흐름을 깨지 않고 제자리 WYSIWYG 수정), **`read` 결과 → Live File 승격**, **Dedupe stale reads**(중복 읽기 자동 뮤트), **Keep code, drop detour**(디스크 코드 변경은 남기고 삽질 구간만 뮤트 + `git diff` 체크포인트 고정), **X-Ray**(모델에 전송되는 정확한 API 페이로드 확인)를 바로 쓸 수 있습니다.
- **`context` 도구:** 모델도 `list`, `show`, `set`, `replace`, `batch` 외에 `ram`, `mount`, `unmount`, `pin`, `unpin`, `mute`, `unmute`, `dedupe`를 직접 호출할 수 있습니다.
- **REPL 명령:** `/ram`, `/mount`, `/unmount`, `/pin`, `/mute`, `/unmute`, `/dedupe`, `/context`.

`task` 도구도 있습니다. 모델이 독립적인 일(넓은 검색, 코드에 대한 질문, 명확한 변경)을 서브에이전트에게 맡기면, 서브에이전트는 빈 컨텍스트로 시작해 `task`를 뺀 같은 도구로 일합니다. 한 스텝에 여러 `readonly: true` `task`를 호출하면 병렬로 실행되며(파일 수정 가능한 작업은 충돌 방지를 위해 순차 실행), `hollow` 서브에이전트는 `effort` 인자나 `config.json`의 `"subagent": {"model", "effort"}`로 추론 강도와 모델을 따로 배분할 수 있습니다. 대화에는 서브에이전트의 최종 보고만 들어오지만, 사용자는 서브에이전트가 일하는 모습을 볼 수 있습니다. 웹 UI에서는 `task` 호출 안에서 서브에이전트의 글과 도구 호출이 실시간으로 나오고(실행 중엔 펼쳐짐), 그 작업이 세션에 저장되어 새로고침 후에도 남습니다. 터미널에서는 `┌─ task:`와 `└─ task done` 사이에 보입니다. claude가 자기 Task 도구로 띄운 서브에이전트도 똑같이 보입니다. `--confirm`과 Stop도 그대로 적용됩니다.

시스템 메시지와 현재 단계의 메시지는 고칠 수 없고, 도구 호출과 그 출력은 함께 남기거나 함께 지워야 합니다. 그래서 어떻게 편집해도 API에 보낼 수 있는 기록이 유지됩니다. 컨텍스트가 `--context-warn`(`HOLLOW_CONTEXT_WARN`, 프로필 `config.json`의 `"context_warn"`, 기본 100000토큰, `0`이면 끔)을 넘으면 도구 출력 끝에 정리를 권하는 한 줄이 붙습니다. 시스템 프롬프트는 바꾸지 않으므로 프롬프트 캐시가 깨지지 않습니다. REPL의 `/context`로 사람도 같은 목록을 볼 수 있습니다.

그래도 대화가 모델의 컨텍스트 창을 넘어 요청이 실패하면, 하네스는 포기하지 않고 모델에게 대화의 목록(`context list` 출력)만 보여 준 뒤 `context` 도구로 정리하게 합니다. 이때는 시스템 프롬프트를 뺀 모든 메시지를 고칠 수 있습니다. 정리가 끝나면 그 단계를 다시 시도하고, 아무것도 줄지 않았으면 오류로 턴을 멈춥니다.

## 세션

완료한 턴마다 세션을 `.hollow/sessions/`에 JSON으로 저장합니다. `--sessions-dir` 또는 `HOLLOW_SESSIONS_DIR`로 경로를 바꿀 수 있습니다. 시작과 종료 시 세션 ID가 표준 오류에 표시됩니다. 이전 Python 버전이 저장한 세션도 그대로 불러옵니다.

```bash
hollow --sessions                         # ID, 갱신 시각, 메시지 수, 첫 질문
hollow --resume                           # 최근 세션 (--continue 또는 -c)
hollow --resume 20261206-123000-a1b2       # ID 또는 고유한 접두사
hollow -c "이어서 설명해 줘"
```

REPL에서 `/model [name]`으로 모델 조회/변경, `/effort [level]`로 추론 강도 조회/변경, `/profile`로 프로필 관리, `/diff`와 `/undo`로 프로필 변경 검토와 되돌리기, `/feedback`으로 이 세션의 턴이 어떻게 받아들여졌는지 보기, `/sessions`로 세션 목록 보기, `/resume [id]`로 대화 이어가기를 할 수 있습니다. `/new`는 새 ID로 시작하고, `/clear`는 현재 ID의 대화 기록을 비웁니다. `/quit`로 종료합니다.

REPL에서 여러 줄을 입력하는 방법은 세 가지입니다.

- `"""`로 시작해 `"""`로 끝나는 줄까지 한 메시지로 보냅니다(들여쓰기 유지). 입력 중 Ctrl+C로 취소할 수 있습니다.
- 줄 끝에 `\`를 붙이면 다음 줄로 이어집니다.
- 여러 줄을 붙여넣으면 자동으로 한 메시지로 묶습니다(터미널에서만).

### 스크립트에서 쓰기

파이프로 넣은 입력은 `<stdin>` 태그로 감싸 프롬프트에 붙고, 프롬프트가 없으면 그 입력이 프롬프트가 됩니다(그래서 `cat task.md | hollow`는 REPL 줄로 읽지 않고 한 턴을 실행합니다). `--json`은 턴을 한 줄에 JSON 객체 하나씩 출력합니다. 웹 UI 이벤트와 같은 `turn_start`, `text`, `text_end`, `message`, `tool_call`, `tool_result`, `notice`, `task_start`, `task_end`(서브에이전트의 이벤트에는 `task` id가 붙음) 뒤에 `answer`와 `stats`(`steps`, `toolCalls`, `inputTokens`)가 담긴 `done`이나 `error`가 옵니다. `--json`에는 프롬프트가 필요하고 `--confirm`과 함께 쓸 수 없습니다.

## 웹 UI

`hollow --web`은 같은 에이전트를 터미널 대신 브라우저 화면으로 띄웁니다. 답변은 스트리밍되며 마크다운으로 렌더링되고, `bash` 명령은 출력과 종료 상태가 담긴 접이식 블록으로 보입니다. 세션 목록과 프로필/모델/추론 강도 설정, 라이트/다크 전환 버튼(직접 고르기 전까지는 시스템 테마를 따름)도 있습니다. **Stop**은 Ctrl+C처럼 턴을 멈추고(실행 중인 명령은 종료, 진행 상황은 저장), "Ask before running commands"를 켜면 명령마다 **Run**/**Deny**를 누를 때까지 기다립니다. 내가 쓴 메시지에 마우스를 올리면 **수정**하거나 **다시 실행**할 수 있습니다. 그 메시지와 그 뒤의 내용이 새 턴으로 바뀝니다. 턴에서 프로필이 바뀌면 바뀐 파일을 알려 주는 카드가 뜨고, 위쪽의 **Changes**를 누르면 diff와 **Undo** 버튼이 있는 창이 열립니다. 입력창에서도 REPL의 슬래시 명령(`/new`, `/clear`, `/model`, `/effort`, `/profile`, `/resume`, `/diff`, `/undo`, `/feedback`)을 쓸 수 있습니다. Enter로 보내고 Shift+Enter로 줄을 바꿉니다. 이 화면 전체를 AI가 자기 화면으로 바꿀 수 있습니다: [AI가 만드는 UI](#ai가-만드는-ui)를 보세요.

```bash
hollow --web                    # http://127.0.0.1:8765/#token=... 을 엽니다
hollow --web -c                 # 최근 세션 이어서
hollow --web --no-browser --port 9000
```

서버는 127.0.0.1에서만 열립니다(기본 포트 8765, `--port` 또는 `HOLLOW_WEB_PORT`, 사용 중이면 빈 포트를 고릅니다). 셸 명령을 실행할 수 있는 서버라서 모든 API 호출에 출력된 URL의 무작위 토큰이 필요하고, 다른 Host 헤더로 온 요청은 거절합니다. 그래서 브라우저에 열린 다른 웹 페이지가 hollow를 조작할 수 없습니다. 토큰은 실행할 때마다 바뀌니 터미널에 나온 URL로 여세요. 터미널에서 Ctrl+C를 누르면 서버가 꺼집니다(실행 중인 턴은 먼저 멈추고 저장합니다).

## 도구 실행과 안정성

`--confirm`은 각 `bash` 명령 실행 전에 확인합니다. `--timeout`의 기본값은 명령당 30초이며, 시간이 초과되면 명령이 띄운 백그라운드 프로세스까지 함께 종료합니다. 명령의 표준 입력은 비어 있고, 표준 오류는 순서대로 표준 출력에 합쳐지며, ANSI 제어 문자는 자동 제거됩니다. 긴 출력은 앞부분과 뒷부분을 남기고 가운데를 자르면서 전체 내용을 임시 파일(권한 `0600`)에 저장해 필요할 때 `read`/`search`로 다시 볼 수 있게 경로를 알려 줍니다. `--max-steps`의 기본값은 일반 턴에서 `0`(무제한), 무인 `--eval` 실행에서는 `50`입니다(`--max-steps N`이나 `config.json`의 `"max_steps"`로 상한을 걸 수 있고, 한도에 도달하면 마무리 요약을 저장한 뒤 `/continue`로 이어갈 수 있습니다).

모델 응답은 스트리밍으로 바로 출력되고, 429·5xx·네트워크 오류는 백오프하며 최대 4번 시도합니다(출력이 시작된 뒤에는 재시도하지 않습니다). 서버가 2분 동안 아무것도 보내지 않으면 네트워크 오류로 봅니다. 턴 도중 Ctrl+C를 누르거나 오류·단계 한도로 멈추면 그때까지의 진행 내용을 저장하고(실행되지 않은 도구 호출은 중단됨으로 표시) REPL로 돌아옵니다. "계속"이라고 입력하면 이어서 진행합니다. 모델이 한 번도 응답하지 못한 턴은 저장하지 않습니다.

## 개발

```bash
npm test          # node --test, 설치 필요 없음
npm install       # 타입 검사기용으로만 필요
npm run check     # tsc --noEmit
```
